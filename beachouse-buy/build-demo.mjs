// Puts the real server, the real screens and the pretend Mindbody into one page: demo/index.html (with the plan) and demo/live.html (just the app, served at /demo)
import fs from 'node:fs';
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const server = read('worker.js').replace(/^export default \{[\s\S]*$/m, '').replace(/^export /gm, '');
const code = [server, read('demo/mindbody.js').replace(/^export /gm, ''), read('www/words.js'), read('www/qr.js'), read('www/app.js')].join('\n').replace(/<\/script/g, '<\\/script');
for (const [from, to] of [['demo/page.html', 'demo/index.html'], ['demo/show.html', 'demo/live.html']]) fs.writeFileSync(new URL(to, import.meta.url), read(from).replace('{{CSS}}', () => read('www/style.css')).replace('{{CODE}}', () => code));
