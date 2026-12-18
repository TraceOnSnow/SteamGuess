import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';

const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
};

/** Serves the built front end from distDir; unknown paths get index.html so client routes work. */
export function createStaticHandler(distDir) {
  return function serveStatic(request, response) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      response.statusCode = 400;
      response.end('Bad request.');
      return;
    }
    const requested = resolve(distDir, `.${pathname === '/' ? '/index.html' : pathname}`);
    const fromDist = relative(distDir, requested);
    const outsideDist = fromDist === '..' || fromDist.startsWith(`..${sep}`) || isAbsolute(fromDist);
    let file = outsideDist ? resolve(distDir, 'index.html') : requested;
    if (!existsSync(file) || statSync(file).isDirectory()) file = resolve(distDir, 'index.html');
    if (!existsSync(file)) {
      response.statusCode = 503;
      response.end('Run npm run build before starting the server.');
      return;
    }
    response.statusCode = 200;
    response.setHeader('Content-Type', mime[extname(file)] || 'application/octet-stream');
    if (file.endsWith('index.html')) response.setHeader('Cache-Control', 'no-cache');
    else if (extname(file) === '.json') response.setHeader('Cache-Control', 'no-store');
    else response.setHeader('Cache-Control', 'public, max-age=3600');
    if (request.method === 'HEAD') return response.end();
    createReadStream(file).pipe(response);
  };
}
