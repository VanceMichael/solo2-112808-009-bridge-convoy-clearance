import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const sourceDir = new URL('../samples/', import.meta.url);

export async function makeSourceServer() {
  // 清单限定本次发布的演练资料。表内记录以登记形态原样返回。
  const feeds = JSON.parse(await readFile(new URL('index.json', sourceDir), 'utf8'));
  const tables = await Promise.all(feeds.map(async (name) => {
    const content = await readFile(new URL(`${name}.json`, sourceDir), 'utf8');
    return [`/feeds/${name}`, content];
  }));
  const responses = new Map([['/feeds', JSON.stringify(feeds)], ...tables]);

  return createServer((request, response) => {
    const body = responses.get(new URL(request.url, 'http://localhost').pathname);
    response.setHeader('content-type', 'application/json; charset=utf-8');
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' });
      response.end(JSON.stringify({ error: '资料只接受读取' }));
      return;
    }
    if (body === undefined) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: '未登记的资料' }));
      return;
    }
    response.end(body);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8040);
  const server = await makeSourceServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`演练资料已开始提供 http://127.0.0.1:${server.address().port}/feeds`);
  });
}
