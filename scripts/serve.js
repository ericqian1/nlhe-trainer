// Tiny static file server for local development (works on old Node versions).
// ES modules and fetch() need http://, so opening index.html from disk won't work.
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.PORT) || 8080;
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

// Local trainee history: the app POSTs each graded decision here and it is
// appended to .trainer/history.jsonl (gitignored; see .trainer/README.md).
// Only this dev server has the endpoint; on GitHub Pages history stays in
// the browser's localStorage.
const trainerDir = path.join(root, '.trainer');
function appendHistory(req, res) {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 1e6) req.destroy();
  });
  req.on('end', () => {
    try {
      const recs = [].concat(JSON.parse(body)).filter((r) => r && typeof r.id === 'string' && Number.isFinite(r.lossPot));
      fs.mkdirSync(trainerDir, { recursive: true });
      if (recs.length) fs.appendFileSync(path.join(trainerDir, 'history.jsonl'), recs.map((r) => `${JSON.stringify(r)}\n`).join(''));
      res.writeHead(204).end();
    } catch (e) {
      res.writeHead(400).end('Bad record');
    }
  });
}

http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/history') return appendHistory(req, res);
  let p = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(root, p);
  if (!file.startsWith(root)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err && p === '/.trainer/history.jsonl') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(''); // no history yet
      return;
    }
    if (err) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
}).listen(port, () => console.log(`Preflop trainer: http://localhost:${port}/`));
