import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '../dist');
const swPath = path.resolve(distDir, 'sw.js');
const manifestPath = path.resolve(distDir, 'manifest.webmanifest');

console.log('\n========================================');
console.log('   PWA SHELL PRECACHE VERIFICATION');
console.log('========================================\n');

if (!fs.existsSync(distDir)) {
  console.error(`ERROR: dist directory does not exist at ${distDir}`);
  process.exit(1);
}

if (!fs.existsSync(swPath)) {
  console.error(`ERROR: Service worker file sw.js does not exist at ${swPath}`);
  process.exit(1);
}

if (!fs.existsSync(manifestPath)) {
  console.error(`ERROR: Web manifest manifest.webmanifest does not exist at ${manifestPath}`);
  process.exit(1);
}

const swContent = fs.readFileSync(swPath, 'utf8');

// Match precacheAndRoute([...])
const match = swContent.match(/precacheAndRoute\(\s*(\[.*?\])\s*,\s*\{/s);

if (!match) {
  console.error('ERROR: Could not find precacheAndRoute call in sw.js');
  process.exit(1);
}

let precacheList;
try {
  // Parse array of { url: "...", revision: "..." }
  precacheList = new Function(`return ${match[1]}`)();
} catch (err) {
  console.error('ERROR: Failed to parse precache manifest array from sw.js:', err);
  process.exit(1);
}

console.log(`Precache Manifest contains ${precacheList.length} assets:\n`);

const forbiddenExtensions = [
  '.pack',
  '.zst',
  '.pmtiles',
  '.bin',
  '.sqlite',
  '.sqlite-wal',
  '.sqlite-shm',
  '.csr',
  '.tar'
];

const forbiddenKeywords = [
  'city-nyc',
  'walk_graph',
  'timetable',
  'ultra_transfers',
  'transit.sqlite'
];

let violationCount = 0;
const uniqueUrls = new Set();

for (const entry of precacheList) {
  const url = entry.url;
  uniqueUrls.add(url);
  const rev = entry.revision ? `[rev: ${entry.revision.slice(0, 8)}]` : '[hash-in-url]';
  console.log(`  ✓ ${url.padEnd(45)} ${rev}`);

  const lowerUrl = url.toLowerCase();

  for (const ext of forbiddenExtensions) {
    if (lowerUrl.endsWith(ext) || lowerUrl.includes(ext + '?')) {
      console.error(`\n🚨 FATAL VIOLATION: Forbidden data pack extension "${ext}" in precache: ${url}`);
      violationCount++;
    }
  }

  for (const kw of forbiddenKeywords) {
    if (lowerUrl.includes(kw)) {
      console.error(`\n🚨 FATAL VIOLATION: Forbidden data pack keyword "${kw}" in precache: ${url}`);
      violationCount++;
    }
  }
}

if (violationCount > 0) {
  console.error(`\n❌ AUDIT FAILED: ${violationCount} data pack violation(s) found in Service Worker!`);
  process.exit(1);
}

const MAX_PRECACHE_TOTAL_BYTES = 5 * 1024 * 1024; // 5 MiB (baseline: ~4.02 MB w/ maplibre-gl 6.19.0)
const MAX_INDEX_BUNDLE_BYTES = 1_600_000;         // 1.6 MB raw (baseline: ~1.31 MB)
const MAX_INDEX_GZIP_BYTES = 450_000;             // 450 kB gzip (baseline: ~372 kB)

let totalPrecacheBytes = 0;
let indexRawBytes = 0;
let indexGzipBytes = 0;
let indexFileName = '';

for (const url of uniqueUrls) {
  const cleanRel = url.split('?')[0].replace(/^\//, '');
  const assetPath = path.resolve(distDir, cleanRel);
  if (!fs.existsSync(assetPath)) continue;
  const stat = fs.statSync(assetPath);
  if (!stat.isFile()) continue;
  totalPrecacheBytes += stat.size;
  if (/^assets\/index-.*\.js$/.test(cleanRel)) {
    indexFileName = cleanRel;
    indexRawBytes = stat.size;
    indexGzipBytes = zlib.gzipSync(fs.readFileSync(assetPath)).byteLength;
  }
}

const budgetViolations = [];
if (totalPrecacheBytes > MAX_PRECACHE_TOTAL_BYTES) {
  budgetViolations.push(
    `Total precache size ${totalPrecacheBytes} B exceeds budget ${MAX_PRECACHE_TOTAL_BYTES} B`
  );
}
if (indexRawBytes > MAX_INDEX_BUNDLE_BYTES) {
  budgetViolations.push(
    `Main bundle ${indexFileName} raw size ${indexRawBytes} B exceeds budget ${MAX_INDEX_BUNDLE_BYTES} B`
  );
}
if (indexGzipBytes > MAX_INDEX_GZIP_BYTES) {
  budgetViolations.push(
    `Main bundle ${indexFileName} gzip size ${indexGzipBytes} B exceeds budget ${MAX_INDEX_GZIP_BYTES} B`
  );
}

console.log(`\n----------------------------------------`);
console.log(`Total unique precached shell assets: ${uniqueUrls.size}`);
console.log(`Total precache size: ${(totalPrecacheBytes / 1024).toFixed(2)} KiB (budget: ${(MAX_PRECACHE_TOTAL_BYTES / 1024).toFixed(0)} KiB)`);
if (indexFileName) {
  console.log(`Main bundle (${indexFileName}): ${(indexRawBytes / 1000).toFixed(2)} kB raw / ${(indexGzipBytes / 1000).toFixed(2)} kB gzip (budget: ${(MAX_INDEX_BUNDLE_BYTES / 1000).toFixed(0)} kB / ${(MAX_INDEX_GZIP_BYTES / 1000).toFixed(0)} kB)`);
}
if (budgetViolations.length > 0) {
  for (const msg of budgetViolations) {
    console.error(`🚨 BUDGET VIOLATION: ${msg}`);
  }
  console.error(`\n❌ AUDIT FAILED: ${budgetViolations.length} bundle budget violation(s) found!`);
  process.exit(1);
}
console.log(`Precache audit PASSED: ZERO data packs present and within byte budgets.`);
console.log(`========================================\n`);
