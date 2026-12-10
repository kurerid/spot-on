import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const page = new URL('./index.html', import.meta.url);
const host = '127.0.0.1';
const port = 4174;

const server = createServer(async (_request, response) => {
  try {
    const html = await readFile(page);
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(html);
  } catch (error) {
    console.error('Cannot read playground/index.html:', error.message);
    response.writeHead(500).end('Cannot load the playground page.');
  }
});

server.on('error', error => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${port} is already in use. The playground may already be open at http://${host}:${port}/`
    : error.message);
  process.exitCode = 1;
});

server.listen(port, host, () => console.log(`http://${host}:${port}/`));
