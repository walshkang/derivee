import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';
import { VitePWA } from 'vite-plugin-pwa';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getGitCommitHash(): string {
  if (process.env.CF_PAGES_COMMIT_SHA) {
    return process.env.CF_PAGES_COMMIT_SHA.slice(0, 7);
  }
  if (process.env.VITE_COMMIT_HASH) {
    return process.env.VITE_COMMIT_HASH.slice(0, 7);
  }
  if (process.env.COMMIT_HASH) {
    return process.env.COMMIT_HASH.slice(0, 7);
  }
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function getBuildTimestamp(): string {
  if (process.env.VITE_BUILD_TIME) {
    return process.env.VITE_BUILD_TIME;
  }
  if (process.env.BUILD_TIME) {
    return process.env.BUILD_TIME;
  }
  return new Date().toISOString();
}

const buildCommitHash = getGitCommitHash();
const buildTimestamp = getBuildTimestamp();


function basemapDevMiddleware() {
  return {
    name: 'basemap-dev-middleware',
    configureServer(server: any) {
      server.middlewares.use('/api/basemap', (req: any, res: any) => {
        const filePath = path.resolve(__dirname, '../DeriveeNative/Derivee/basemap-nyc.pmtiles');
        if (!fs.existsSync(filePath)) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: 'not_found' }));
          return;
        }
        const stat = fs.statSync(filePath);
        const totalSize = stat.size;
        const range = req.headers.range;

        res.setHeader('Content-Type', 'application/vnd.pmtiles');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, ETag');

        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : totalSize - 1;
          const chunksize = (end - start) + 1;
          res.statusCode = 206;
          res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
          res.setHeader('Content-Length', chunksize);
          const stream = fs.createReadStream(filePath, { start, end });
          stream.pipe(res);
        } else {
          res.statusCode = 200;
          res.setHeader('Content-Length', totalSize);
          const stream = fs.createReadStream(filePath);
          stream.pipe(res);
        }
      });

      // Local dev handlers for Street, Citi Bike, Geocode, and Delta APIs when CF Worker isn't proxied
      if (!process.env.DERIVEE_API_URL) {
        server.middlewares.use('/api/health', (_req: any, res: any) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ ok: true, streetRoutingProvider: 'fallback_grid', mode: 'vite-dev' }));
        });

        server.middlewares.use('/api/route/street', async (req: any, res: any) => {
          if (req.method !== 'POST') {
            res.statusCode = 405;
            res.end(JSON.stringify({ error: 'method_not_allowed' }));
            return;
          }
          try {
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(Buffer.from(c));
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const mod = await server.ssrLoadModule('/workers/derivee-api/src/street.ts');
            const legs = Array.isArray(body?.legs) ? body.legs : [];
            const payload = await mod.handleStreetRouteBatch(legs, process.env);
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(payload));
          } catch (err: any) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: err?.message || 'invalid_request', results: {} }));
          }
        });

        server.middlewares.use('/api/live/citibike', async (_req: any, res: any) => {
          try {
            const mod = await server.ssrLoadModule('/workers/derivee-api/src/live.ts');
            const data = await mod.getLiveCitiBikeDocks();
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(data));
          } catch {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ source: 'cached-snapshot', updatedAt: Date.now(), docks: [] }));
          }
        });

        server.middlewares.use('/api/live/ene', async (_req: any, res: any) => {
          try {
            const mod = await server.ssrLoadModule('/workers/derivee-api/src/live.ts');
            const data = await mod.getLiveMtaEquipmentOutages();
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(data));
          } catch {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ source: 'offline-fallback', updatedAt: Date.now(), outages: [] }));
          }
        });

        server.middlewares.use('/api/places/geocode', async (req: any, res: any) => {
          try {
            const urlObj = new URL(req.originalUrl || req.url || '/', 'http://localhost');
            const q = urlObj.searchParams.get('q') || '';
            const mod = await server.ssrLoadModule('/workers/derivee-api/src/live.ts');
            const data = await mod.searchNycPlacesGeocode(q);
            res.statusCode = data.error ? 400 : 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify(data));
          } catch {
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ results: [] }));
          }
        });

        server.middlewares.use('/api/delta', (req: any, res: any) => {
          const urlObj = new URL(req.originalUrl || req.url || '/', 'http://localhost');
          const city = (urlObj.searchParams.get('city') || 'nyc').replace(/[^a-z0-9_-]/gi, '') || 'nyc';
          const localDelta = path.resolve(__dirname, `../observer/pwa-reliability-${city}.json`);
          res.setHeader('Content-Type', 'application/json');
          if (fs.existsSync(localDelta)) {
            res.end(fs.readFileSync(localDelta, 'utf8'));
          } else {
            res.end(JSON.stringify({ city, generated_at: 0, window_days: 30, routes: {} }));
          }
        });

        const transitLinesCache = new Map<string, string>();
        server.middlewares.use('/api/transit-lines', async (req: any, res: any) => {
          const urlObj = new URL(req.originalUrl || req.url || '/', 'http://localhost');
          const city = (urlObj.searchParams.get('city') || 'nyc').replace(/[^a-z0-9_-]/gi, '') || 'nyc';
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Access-Control-Allow-Origin', '*');

          if (transitLinesCache.has(city)) {
            res.end(transitLinesCache.get(city));
            return;
          }

          const packPath = path.resolve(__dirname, `../DeriveeNative/Derivee/city-${city}.pack.zst`);
          if (!fs.existsSync(packPath)) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'not_found' }));
            return;
          }

          try {
            const { init, decompress } = await import('@bokuweb/zstd-wasm');
            const { parseTar } = await import('nanotar');
            await init();
            const compressed = fs.readFileSync(packPath);
            const decompressed = decompress(new Uint8Array(compressed));
            const entries = parseTar(decompressed);
            const geoEntry = entries.find((e) => e.name === 'transit-lines.geojson' && e.data);
            if (!geoEntry?.data) {
              res.statusCode = 404;
              res.end(JSON.stringify({ error: 'transit_lines_missing' }));
              return;
            }
            const text = Buffer.from(geoEntry.data).toString('utf8');
            transitLinesCache.set(city, text);
            res.end(text);
          } catch (err: any) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: err?.message || 'extract_failed' }));
          }
        });

        server.middlewares.use('/api/realtime/arrivals', async (req: any, res: any) => {
          res.setHeader('Content-Type', 'application/json');
          try {
            const urlObj = new URL(req.originalUrl || req.url || '/', 'http://localhost');
            const stopId = urlObj.searchParams.get('stop_id') || urlObj.searchParams.get('stop');
            if (!stopId) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: 'missing_stop' }));
              return;
            }
            const routeId = urlObj.searchParams.get('route_id') || urlObj.searchParams.get('route') || undefined;
            const mod = await server.ssrLoadModule('/workers/derivee-api/src/gtfs.ts');
            const data = await mod.getLiveArrivalsForStop(stopId, { routeId });
            res.end(JSON.stringify(data));
          } catch {
            res.statusCode = 503;
            res.end(JSON.stringify({ error: 'feed_unavailable' }));
          }
        });

        server.middlewares.use('/api/me', (_req: any, res: any) => {
          res.statusCode = 401;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: 'unauthorized', mode: 'vite-dev' }));
        });
      }
    }
  };
}

export const workboxConfig = {
  // Precache app shell assets. index.html is EXCLUDED so the version poll
  // in App.tsx always gets the fresh bundle hash (else updates never detect).
  // Navigations use NetworkFirst runtime caching (below) for offline fallback.
  globPatterns: [
    '**/*.{js,css,ico,pbf,woff,woff2,wasm,json}'
  ],
  // Explicitly exclude any data packs, binary archives, or large data payloads
  globIgnores: [
    '**/index.html',
    '**/*.pack*',
    '**/*.zst',
    '**/*.pmtiles',
    '**/*.bin',
    '**/*.sqlite*',
    '**/*.csr',
    '**/*.tar',
    '**/package.json',
    '**/README.md'
  ],
  navigateFallback: null,
  runtimeCaching: [
    {
      urlPattern: ({ request, url }: { request: Request; url?: URL }) =>
        request.mode === 'navigate' && !url?.pathname.startsWith('/api'),
      handler: 'NetworkFirst' as const,
      options: {
        cacheName: 'navigations',
        networkTimeoutSeconds: 3,
        expiration: {
          maxEntries: 50,
          maxAgeSeconds: 24 * 60 * 60
        }
      }
    }
  ],
  cleanupOutdatedCaches: true
};

export default defineConfig({
  root: __dirname,
  server: process.env.DERIVEE_API_URL
    ? {
        proxy: {
          '/api': {
            target: process.env.DERIVEE_API_URL,
            changeOrigin: true,
          },
        },
      }
    : undefined,
  define: {
    __BUILD_HASH__: JSON.stringify(buildCommitHash),
    __BUILD_TIME__: JSON.stringify(buildTimestamp),
  },
  esbuild: {
    tsconfigRaw: JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        jsx: 'react-jsx',
        jsxImportSource: 'preact'
      }
    })
  },
  worker: {
    format: 'es'
  },
  optimizeDeps: {
    exclude: ['@bokuweb/zstd-wasm']
  },
  plugins: [
    preact(),
    basemapDevMiddleware(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      manifestFilename: 'manifest.webmanifest',
      manifest: {
        name: 'Dérivée',
        short_name: 'Dérivée',
        description: 'Offline-first NYC transit routing & fog-of-war exploration',
        start_url: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#090d13',
        theme_color: '#0d1117',
        categories: ['navigation', 'travel'],
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png'
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png'
          },
          {
            src: '/icons/icon-512-maskable.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable'
          },
          {
            src: '/apple-touch-icon.png',
            sizes: '180x180',
            type: 'image/png'
          },
          {
            src: '/icons/apple-touch-icon.png',
            sizes: '180x180',
            type: 'image/png'
          },
          {
            src: '/icons/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml'
          },
          {
            src: '/favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml'
          }
        ]
      },
      workbox: workboxConfig
    })
  ]
});
