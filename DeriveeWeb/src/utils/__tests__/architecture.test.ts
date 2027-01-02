import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../../..');
const SRC_DIR = path.join(ROOT_DIR, 'src');

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function extractImportSpecifiers(code: string, includeTypeOnly = true): string[] {
  const specs: string[] = [];
  const regex = /(?:import|export)\s+(type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    if (!includeTypeOnly && match[1]) continue;
    specs.push(match[2]);
  }
  return specs;
}

function resolveLocalImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return c;
    }
  }
  return null;
}

function rel(filePath: string): string {
  return path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
}

function isTestFile(filePath: string): boolean {
  return /\.test\.(ts|tsx)$/.test(filePath) || filePath.includes(`${path.sep}__tests__${path.sep}`);
}

describe('Architecture Fitness Functions (PR 1b)', () => {
  it('enforces zero runtime circular dependencies across src/', () => {
    const files = collectTsFiles(SRC_DIR).filter((f) => !isTestFile(f));
    const graph = new Map<string, string[]>();

    for (const file of files) {
      const code = fs.readFileSync(file, 'utf8');
      const deps: string[] = [];
      // Skip erased `import type` / `export type` edges (existing type-only cycle:
      // src/types/routing.ts <-> src/types/streetRouting.ts).
      for (const spec of extractImportSpecifiers(code, false)) {
        const target = resolveLocalImport(file, spec);
        if (target && !isTestFile(target)) deps.push(target);
      }
      graph.set(file, deps);
    }

    const visited = new Set<string>();
    const stack = new Set<string>();
    const cycles: string[] = [];

    const dfs = (node: string, trail: string[]) => {
      visited.add(node);
      stack.add(node);
      for (const next of graph.get(node) ?? []) {
        if (stack.has(next)) {
          const start = trail.indexOf(next);
          cycles.push([...trail.slice(start), next].map(rel).join(' -> '));
        } else if (!visited.has(next)) {
          dfs(next, [...trail, next]);
        }
      }
      stack.delete(node);
    };

    for (const file of files) {
      if (!visited.has(file)) dfs(file, [file]);
    }

    assert.deepEqual(cycles, [], `Circular dependencies detected:\n${cycles.join('\n')}`);
  });

  it('keeps src/routing/ pure (zero Preact, React, MapLibre, UI, or API client imports)', () => {
    const routingDir = path.join(SRC_DIR, 'routing');
    const files = collectTsFiles(routingDir).filter((f) => !isTestFile(f));
    const forbiddenPackages = new Set([
      'preact',
      'preact/hooks',
      'react',
      'react-dom',
      'maplibre-gl',
      'lucide-react',
    ]);
    const forbiddenLayerPrefixes = ['../components', '../hooks', '../api', '../workers'];
    const violations: string[] = [];

    for (const file of files) {
      const code = fs.readFileSync(file, 'utf8');
      for (const spec of extractImportSpecifiers(code)) {
        if (
          forbiddenPackages.has(spec) ||
          forbiddenLayerPrefixes.some((prefix) => spec.startsWith(prefix))
        ) {
          violations.push(`${rel(file)} imports forbidden dependency "${spec}"`);
        }
      }
    }

    assert.deepEqual(violations, [], `Pure routing boundary violations:\n${violations.join('\n')}`);
  });

  it('prevents new raw fetch("/api/...") calls outside src/api/client.ts', () => {
    // Existing legacy callers tracked for gradual migration — do not add new entries.
    const legacyApiFetchAllowlist = new Set([
      'src/components/PackInstaller.tsx',
      'src/components/StationArrivals.tsx',
      'src/components/TransitOverlays.tsx',
    ]);

    const files = collectTsFiles(SRC_DIR).filter(
      (f) => !isTestFile(f) && rel(f) !== 'src/api/client.ts'
    );
    const violations: string[] = [];
    const rawApiFetchPattern = /fetch\s*\(\s*['"`]\/api\//;

    for (const file of files) {
      const relPath = rel(file);
      if (legacyApiFetchAllowlist.has(relPath)) continue;
      const code = fs.readFileSync(file, 'utf8');
      if (rawApiFetchPattern.test(code)) {
        violations.push(`${relPath} issues a raw fetch('/api/...') outside src/api/client.ts`);
      }
    }

    assert.deepEqual(violations, [], `API boundary violations:\n${violations.join('\n')}`);

    const clientCode = fs.readFileSync(path.join(SRC_DIR, 'api', 'client.ts'), 'utf8');
    assert.match(
      clientCode,
      /from\s+['"]\.\/contracts\.ts['"]/,
      'src/api/client.ts must import shared contracts from ./contracts.ts'
    );
  });

  it('keeps haversineMeters canonically defined only in src/routing/geoMath.ts', () => {
    const files = collectTsFiles(SRC_DIR).filter((f) => !isTestFile(f));
    const matches = files
      .filter((f) => /\bfunction\s+haversineMeters\b/.test(fs.readFileSync(f, 'utf8')))
      .map(rel);

    assert.deepEqual(
      matches,
      ['src/routing/geoMath.ts'],
      `Expected canonical haversineMeters in src/routing/geoMath.ts, found: ${matches.join(', ')}`
    );
  });

  it('enforces LOC ceilings on core UI shells', () => {
    const ceilings: Array<{ file: string; maxLoc: number }> = [
      { file: 'src/App.tsx', maxLoc: 350 },
      { file: 'src/components/BasemapView.tsx', maxLoc: 550 },
      { file: 'src/components/BottomSheet.tsx', maxLoc: 450 },
      { file: 'src/components/TripPlanner.tsx', maxLoc: 1600 },
    ];

    for (const { file, maxLoc } of ceilings) {
      const loc = fs.readFileSync(path.join(ROOT_DIR, file), 'utf8').split('\n').length;
      assert.ok(
        loc <= maxLoc,
        `${file} exceeded LOC ceiling (${loc} > ${maxLoc}) — extract cohesive modules before growing`
      );
    }
  });
});
