// Puts the real server, the real screens and the pretend Mindbody into one page: demo/index.html
import fs from 'node:fs';
const read = (f) => fs.readFileSync(new URL(f, import.meta.url), 'utf8');
const server = read('worker.js').replace(/^export default \{[\s\S]*$/m, '').replace(/^export /gm, '');
const code = [server, read('demo/mindbody.js').replace(/^export /gm, ''), read('www/words.js'), read('www/app.js')].join('\n').replace(/<\/script/g, '<\\/script');
fs.writeFileSync(new URL('demo/index.html', import.meta.url), read('demo/page.html').replace('{{CSS}}', () => read('www/style.css')).replace('{{CODE}}', () => code));
