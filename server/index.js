import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createApiHandler } from './api.js';
import { createMultiplayerServer } from './multiplayer/index.js';
import { createStaticHandler } from './static.js';

const rootDir = resolve(process.cwd());
const distDir = resolve(rootDir, 'dist');
const serveStatic = createStaticHandler(distDir);
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '0.0.0.0';
const trustProxy = process.env.STEAMGUESS_TRUST_PROXY === 'true';
let multiplayer;
const databasePath = process.env.STEAMGUESS_DB_PATH || resolve(rootDir, 'data/runtime/steamguess.sqlite');
const api = createApiHandler({
  rootDir,
  dbPath: databasePath,
  trustProxy,
  writeRateLimit: Number(process.env.STEAMGUESS_WRITE_RATE_LIMIT || 60),
  health: () => multiplayer?.health() ?? { status: 'starting' },
});
const contentSecurityPolicy = [
  "default-src 'self'",
  "base-uri 'self'",
  "connect-src 'self'",
  "font-src 'self' data:",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data: https://shared.akamai.steamstatic.com https://cdn.cloudflare.steamstatic.com",
  "object-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
].join('; ');

function securityHeaders(response) {
  response.setHeader('Content-Security-Policy', contentSecurityPolicy);
  response.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  response.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
}

const server = createServer(async (request, response) => {
  securityHeaders(response);
  const startedAt = Date.now();
  if (process.env.STEAMGUESS_REQUEST_LOG === 'true') {
    response.on('finish', () => {
      console.log(`${request.method} ${new URL(request.url ?? '/', 'http://localhost').pathname} ${response.statusCode} ${Date.now() - startedAt}ms`);
    });
  }

  if (multiplayer && await multiplayer.serveScreenshot(request, response)) return;
  if ((request.url ?? '').startsWith('/api/')) return api(request, response);
  serveStatic(request, response);
});

// Load tests open many rooms from one address; STEAMGUESS_MULTIPLAYER_LIMITS=off lifts the per-address limits.
const multiplayerLimits = process.env.STEAMGUESS_MULTIPLAYER_LIMITS === 'off'
  ? { connectionsPerAddress: 0, roomCreatesPerAddress: 0, roomJoinsPerAddress: 0, eventsPerSocket: 0, maxRooms: 0 }
  : {};
multiplayer = createMultiplayerServer(server, { rootDir, dbPath: databasePath, trustProxy, limits: multiplayerLimits });

server.listen(port, host, () => {
  console.log(`SteamGuess server listening on http://${host}:${port}`);
});

async function shutdown(signal) {
  console.log(`${signal} received; shutting down.`);
  server.close(async () => {
    await multiplayer?.close();
    api.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
