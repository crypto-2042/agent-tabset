import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';

export function servePlayground(
  request: IncomingMessage,
  response: ServerResponse,
  port: number,
): boolean {
  if (
    request.method !== 'GET' ||
    request.headers.host !== `127.0.0.1:${port}` ||
    !request.url
  )
    return false;
  const path = request.url.split('?')[0];
  const script = path === '/playground/fixture.js';
  if (
    !script &&
    path !== '/playground/' &&
    path !== '/playground/a' &&
    path !== '/playground/b'
  )
    return false;

  const file = script ? 'fixture.js' : 'index.html';
  void readFile(new URL('../playground/' + file, import.meta.url)).then(
    (bytes) => {
      response.writeHead(200, {
        'Content-Type': script
          ? 'text/javascript; charset=utf-8'
          : 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(bytes);
    },
    () => {
      response.writeHead(404).end();
    },
  );
  return true;
}
