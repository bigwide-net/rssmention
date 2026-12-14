// Dev server: rssmention-ui from dist/ and the example forum from example/ (or --data <dir>). The
// forum's files are served with CORS, as rssmention serves its feeds. https://forum.example in the
// data files becomes this server's origin.
//
//   node scripts/serve.mjs [--port 8097] [--rewrite] [--no-root] [--theme <file.css>] [--data <dir>] [--config <json>]
//
// --rewrite: /p/* serves index.html (pretty URLs, as rssmention does). Without it, only /index.html?show=... works.
// --no-root: / doesn't serve index.html.
// --config: the content of /rssmention-ui-config.json, e.g. '{"theme-selector": false}'.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = name => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const port = Number(opt('--port') ?? 8097);
const rewrite = args.includes('--rewrite');
const root = !args.includes('--no-root');
const theme = opt('--theme') && path.resolve(opt('--theme'));
const data = path.resolve(opt('--data') ?? path.join(dir, 'example'));
const dist = path.join(dir, 'dist');
const config = opt('--config');
const OWN = ['/index.html', '/rssmention-ui.js', '/rssmention-ui.css', '/theme.css'];

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.md': 'text/markdown',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' };
const TEXT = new Set(['.json', '.md', '.svg']);

http.createServer((req, res) => {
    const origin = `http://${req.headers.host}`;
    let p = decodeURIComponent(new URL(req.url, origin).pathname);
    if (p == '/' && root || rewrite && p.startsWith('/p/'))
        p = '/index.html';
    if (p == '/rssmention-ui-config.json' && config != undefined) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(config);
        return;
    }
    const own = OWN.includes(p) || p.startsWith('/rssmention-themes/');
    const base = own ? (p == '/theme.css' && theme ? path.dirname(theme) : dist) : data;
    const file = own && p == '/theme.css' && theme ? theme : path.join(base, p);
    if (!file.startsWith(base) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end('{"type":"NotFoundError","message":"Not found"}');
        console.log(`404 ${req.url}`);
        return;
    }
    const ext = path.extname(file);
    let body = fs.readFileSync(file);
    const headers = { 'Content-Type': (TYPES[ext] ?? 'application/octet-stream') + (TEXT.has(ext) || own ? '; charset=utf-8' : ''), 'Cache-Control': 'no-cache' };
    if (!own) {
        Object.assign(headers, { 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
        if (ext == '.json' && p.includes('/groups/'))
            headers['Content-Type'] = 'application/feed+json; charset=utf-8';
        if (TEXT.has(ext))
            body = body.toString('utf8').replaceAll('https://forum.example', origin);
    }
    res.writeHead(200, headers);
    res.end(body);
}).listen(port, () => {
    console.log(`rssmention-ui dev server: http://localhost:${port}/  (data: ${path.relative(process.cwd(), data) || '.'})`);
    console.log(`  /p/* rewrite: ${rewrite ? 'on' : 'off'}, / serves index.html: ${root ? 'yes' : 'no'}${theme ? `, theme: ${theme}` : ''}`);
});
