// Puts the server and the screens into one file, dist/worker.js, to paste into Cloudflare's own editor.
import fs from 'node:fs';
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const files = Object.fromEntries([['index.html', 'text/html;charset=utf-8'], ['style.css', 'text/css;charset=utf-8'], ['qr.js', 'text/javascript;charset=utf-8'], ['app.js', 'text/javascript;charset=utf-8'], ['words.js', 'text/javascript;charset=utf-8']].map(([f, type]) => ['/' + f, [type, read('www/' + f)]]));
files['/demo'] = ['text/html;charset=utf-8', read('demo/live.html')];   // run build-demo.mjs first
fs.mkdirSync(new URL('dist/', import.meta.url), { recursive: true });
fs.writeFileSync(new URL('dist/worker.js', import.meta.url), read('worker.js').replace('const FILES = {};', () => 'const FILES = ' + JSON.stringify(files) + ';'));
