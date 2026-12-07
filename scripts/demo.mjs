import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const html = await readFile(new URL('../tests/fixtures/demo.html', import.meta.url));
const port = Number(process.argv[2] ?? 4173);
const server = createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  if (pathname === '/api/users') {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify([{ name: 'Taylor Kim', role: 'Viewer', status: 'Active' }]));
    return;
  }
  if (pathname === '/login') response.setHeader('set-cookie', 'demo_session=fixture; Path=/; SameSite=Lax');
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(html);
});
server.listen(port, '127.0.0.1', () => console.log(`Demo running at http://127.0.0.1:${server.address().port}/`));
