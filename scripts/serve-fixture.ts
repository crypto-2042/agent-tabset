import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const html = await readFile('fixtures/native-webmcp/index.html');
const script = await readFile('fixtures/native-webmcp/dist/fixture.js');
createServer((request, response) => {
  const path = request.url?.split('?')[0];
  if (
    path !== '/' &&
    path !== '/a' &&
    path !== '/b' &&
    path !== '/plain' &&
    path !== '/fixture.js'
  ) {
    response.writeHead(404);
    response.end();
    return;
  }
  response.setHeader(
    'Content-Type',
    path === '/fixture.js' ? 'application/javascript' : 'text/html',
  );
  response.end(
    path === '/plain'
      ? '<h1>No tools here</h1>'
      : path === '/fixture.js'
        ? script
        : html,
  );
}).listen(8787, '127.0.0.1', () =>
  console.error(
    'Native WebMCP fixture: http://127.0.0.1:8787 (multi-page: /a and /b)',
  ),
);
