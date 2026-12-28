// End-to-end tests: each one runs the real command in a throwaway folder, in front of a small
// local site. No network. Run with `npm test`.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { localCookie, localName } from '../lib/server.js';

const BIN = fileURLToPath(new URL('../bin/patchin.js', import.meta.url));
const CLOUDFLARED = fileURLToPath(new URL('./fake-cloudflared.mjs', import.meta.url));
const FAKE_NET = `--import=${new URL('./fake-net.mjs', import.meta.url)}`;
fs.chmodSync(CLOUDFLARED, 0o755);

const made = [];
process.on('exit', () => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));

// A project folder holding these files.
function project(files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'patchin-test-')));
  made.push(dir);
  write(dir, files);
  return dir;
}
function write(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), typeof text === 'object' && !Buffer.isBuffer(text) ? JSON.stringify(text) : text);
  }
}

const HOME = '<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1></body></html>';

// The real site: pages by path, or functions for anything special. Records what reached it.
async function site(t, pages = {}) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    const answer = { '/': HOME, '/about': HOME.replaceAll('Home', 'About'), ...pages }[req.url.split('?')[0]];
    if (typeof answer === 'function') return answer(req, res);
    res.writeHead(answer ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    res.end(answer || '<!doctype html><title>Not found</title><body>No such page</body>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, seen };
}

const live = new Set();
process.on('exit', () => live.forEach((c) => c.kill('SIGKILL')));

function start(cwd, args, env = {}) {
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...process.env, PATCHIN_CLOUDFLARED: CLOUDFLARED, ...(args.includes('--tunnel') && { NODE_OPTIONS: FAKE_NET }), ...env } });
  live.add(child);
  const p = { child, out: '' };
  child.stdout.on('data', (d) => (p.out += d));
  child.stderr.on('data', (d) => (p.out += d));
  p.done = new Promise((r) => child.on('close', (code) => { live.delete(child); r(code); }));
  return p;
}

// A command that finishes by itself. One that doesn't is a failure, not a wait.
async function run(cwd, args, env) {
  const p = start(cwd, args, env);
  const timer = setTimeout(() => p.child.kill('SIGKILL'), 15000);
  const code = await p.done;
  clearTimeout(timer);
  return { code, out: p.out };
}

async function until(check, what) {
  const end = Date.now() + 10000;
  for (;;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) assert.fail(`waited 10 s for ${what}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

// The preview, up and running.
async function preview(t, cwd, args, env) {
  const p = start(cwd, ['--port', '0', ...args], env);
  t.after(async () => { p.child.kill('SIGTERM'); await p.done; });
  let ended = null;
  p.done.then((code) => (ended = code));
  await until(() => {
    if (ended !== null) assert.fail(`it stopped (exit ${ended}):\n${p.out}`);
    return /Ctrl-C stops it/.test(p.out);
  }, `the preview:\n${p.out}`);
  const [, host, port] = p.out.match(/Open +http:\/\/([^:]+):(\d+)/);
  p.host = host;
  p.port = Number(port);
  p.get = (url, { method = 'GET', headers = {}, body, as = host } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method, headers: { host: `${as}:${port}`, ...headers } }, async (res) => {
      const chunks = [];
      for await (const c of res) chunks.push(c);
      const raw = Buffer.concat(chunks);
      resolve({ status: res.statusCode, headers: res.headers, raw, text: raw.toString() });
    });
    req.on('error', reject);
    req.end(body);
  });
  p.state = async () => JSON.parse((await p.get('/__patchin/state')).text);
  return p;
}

const tags = (html) => (html.match(/<(?:script|link)[^>]*__patchin[^>]*>/g) || []).map((x) => x.replaceAll('/__patchin/', ''));

describe('the preview', { concurrency: 6 }, () => {
  test('one address is enough: finds the code, puts it where it belongs, bundles imports, writes nothing', async (t) => {
    const s = await site(t);
    const dir = project({
      'src/site.js': 'import { hi } from "./util.js"; hi();',
      'src/util.js': 'export const hi = () => console.log("from util");',
      'src/look.css': 'body { color: red }',
      'src/pages/home.js': 'console.log("home")',
      'src/pages/about.ts': 'const n: number = 1; console.log("about", n)',
      'src/site.test.js': 'throw 1', 'src/types.d.ts': 'type A = 1'
    });
    const p = await preview(t, dir, [s.url]);
    const home = (await p.get('/')).text;
    assert.deepEqual(tags(home), ['<script src="reload.js">', '<link rel="stylesheet" href="look.css">', '<script src="site.js" defer>', '<script src="pages-home.js" defer>']);
    assert.ok(home.indexOf('look.css') < home.indexOf('</head>') && home.indexOf('site.js') > home.indexOf('<h1>'));
    assert.equal(tags((await p.get('/about/')).text).at(-1), '<script src="pages-about.js" defer>', 'with or without the last slash');
    assert.match((await p.get('/about')).text, /pages-about\.js/);
    const js = await p.get('/__patchin/site.js');
    assert.match(js.text, /from util/);
    assert.match(js.text, /\/\/# sourceMappingURL=data:/, 'errors point at the real source');
    assert.match(js.headers['content-type'], /^text\/javascript/);
    assert.match(p.out, /src\/pages\/about\.ts +\/about, before <\/body>/);
    assert.doesNotMatch(p.out, /util/);
    assert.deepEqual(fs.readdirSync(dir), ['src']);
  });

  test('no src/ folder: the code next to you is used; named files are used as named', async (t) => {
    const s = await site(t);
    const dir = project({ 'a.js': '1', 'vite.config.js': '2', 'deep/b.js': '3', 'deep/c.css': 'a{b:c}' });
    assert.deepEqual(tags((await (await preview(t, dir, [s.url])).get('/')).text).slice(1), ['<script src="a.js" defer>']);
    const p = await preview(t, dir, [s.url, 'deep/b.js', './deep/c.css']);
    assert.deepEqual(tags((await p.get('/')).text).slice(1), ['<link rel="stylesheet" href="deep-c.css">', '<script src="deep-b.js" defer>']);
  });

  test('saving: CSS and JS are told apart; new and deleted files are noticed', async (t) => {
    const s = await site(t);
    const dir = project({ 'src/site.js': 'console.log(1)', 'src/look.css': 'a { color: red }' });
    const p = await preview(t, dir, [s.url]);
    const first = await p.state();
    write(dir, { 'src/look.css': 'a { color: blue }' });
    const css = await until(async () => { const n = await p.state(); return n.css !== first.css && n; }, 'the CSS change');
    assert.equal(css.js, first.js);
    write(dir, { 'src/site.js': 'console.log(2)' });
    const js = await until(async () => { const n = await p.state(); return n.js !== css.js && n; }, 'the JS change');
    assert.equal(js.css, css.css);
    write(dir, { 'src/pages/about.js': 'console.log("new")' });
    await until(async () => (await p.state()).js !== js.js, 'the new file');
    assert.match((await p.get('/about')).text, /pages-about\.js/);
    fs.rmSync(path.join(dir, 'src/pages/about.js'));
    await until(async () => (await p.state()).js === js.js, 'the file going away');
    assert.doesNotMatch((await p.get('/about')).text, /pages-about\.js/);
    // Two files that would be served under one name: said once, and the rest carries on.
    write(dir, { 'src/site.ts': '3' });
    await until(async () => (await p.state(), /! src\/site\.js and src\/site\.ts would both be served as site\.js/.test(p.out)), 'the clash');
    assert.match((await p.get('/')).text, /site\.js/);
    assert.equal(p.out.match(/would both/g).length, 1);
    fs.rmSync(path.join(dir, 'src/site.ts'));
    assert.match(p.out, /↻ src\/look\.css\n↻ src\/site\.js\n\+ src\/pages\/about\.js\n- src\/pages\/about\.js/);
  });

  test('a broken save: the last good version keeps running, the error reaches the page once, and clears', async (t) => {
    const s = await site(t);
    const dir = project({ 'src/site.js': 'import "./part.js"', 'src/part.js': 'console.log("good")' });
    const p = await preview(t, dir, [s.url]);
    const good = await p.state();
    write(dir, { 'src/part.js': 'console.log(;' });
    const bad = await until(async () => { const n = await p.state(); return n.errors.length && n; }, 'the error');
    assert.deepEqual(bad.errors, [{ at: 'src/part.js:1:13', text: 'Unexpected ";"', code: 'console.log(;' }]);
    assert.equal(bad.js, good.js, 'no reload into broken code');
    assert.match((await p.get('/__patchin/site.js')).text, /good/);
    write(dir, { 'src/part.js': 'console.log("better")' });
    await until(async () => { const n = await p.state(); return !n.errors.length && n.js !== good.js; }, 'the fix');
    assert.match(p.out, /✗ src\/site\.js didn't build \(the page keeps the last version that did\)[\s\S]*✓ src\/site\.js builds again/);
    assert.equal(p.out.match(/didn't build/g).length, 1);
  });

  test('broken from the start: it says so, serves nothing stale, and recovers', async (t) => {
    const s = await site(t);
    const dir = project({ 'src/site.js': 'import "./part.js"', 'src/part.js': 'const = 1', 'dist/site.js': 'console.log("last week")' });
    const p = await preview(t, dir, [s.url]);
    assert.match(p.out, /✗ src\/site\.js didn't build\n/);
    assert.equal((await p.state()).errors.length, 1);
    assert.doesNotMatch(p.out, /src\/part\.js didn't build|[·✗] src\/part\.js/, 'told once, by the file that loads it');
    assert.match(p.out, / {2}✗ src\/site\.js +every page/);
    assert.equal((await p.get('/__patchin/site.js')).text, '');
    assert.equal((await p.get('/')).status, 200);
    const before = await p.state();
    write(dir, { 'src/part.js': 'console.log("now")' });
    await until(async () => (await p.state()).js !== before.js, 'the fix');
    assert.match((await p.get('/__patchin/site.js')).text, /now/);
  });

  test('--replace swaps the site\'s own tag where it stands', async (t) => {
    const s = await site(t, {
      '/': `<!doctype html><html><head>
<link rel="preload" as="script" href="https://cdn.example/v1/site.min.js">
<link rel="stylesheet" href="https://cdn.example/v1/look.min.css" integrity="sha384-x" crossorigin="anonymous"/>
<style id="extra">a{}</style><script data-id="boot@v1">old()</script></head><body>
<script src="https://cdn.example/v1/site.min.js" integrity="sha384-abc" crossorigin="anonymous" data-note="a > b" defer></script>
<script src="/other.js"></script><script src="https://cdn.example/v1/site.min.js"></script></body></html>`
    });
    const dir = project({ 'src/site.js': '1', 'src/look.css': 'a{b:c}', 'src/extra.css': 'a{b:d}', 'src/boot.js': '2' });
    const p = await preview(t, dir, [s.url, '--replace', 'src/site.js=/v*/site.min.js', '--replace', 'src/look.css=look.min.css', '--replace', 'src/extra.css=id="extra"', '--replace', './src/boot.js=boot@']);
    const html = (await p.get('/')).text;
    assert.equal(html, `<!doctype html><html><head>

<link rel="stylesheet" href="/__patchin/look.css">
<link rel="stylesheet" href="/__patchin/extra.css"><script data-id="boot@v1" src="/__patchin/boot.js"></script><script src="/__patchin/reload.js"></script>
</head><body>
<script data-note="a > b" defer src="/__patchin/site.js"></script>
<script src="/other.js"></script></body></html>`);
    assert.match(p.out, /src\/site\.js +to replace "\/v\*\/site\.min\.js"/);
    // …and what it really took the place of, before any page is opened.
    assert.ok(p.out.indexOf('✓ src/site.js is in place of https://cdn.example/v1/site.min.js (checked on /)') < p.out.indexOf('Open  '));
    assert.match(p.out, /✓ src\/boot\.js is in place of pasted code, 1 line: old\(\) \(checked on \/\)/);
  });

  test('--replace also covers files the site\'s scripts load by address, and says when nothing matches', async (t) => {
    const s = await site(t, { '/js/chunk.min.js': (req, res) => res.end('theirs') });
    const dir = project({ 'src/chunk.js': 'console.log("mine")' });
    const p = await preview(t, dir, [s.url, '--replace', 'src/chunk.js=chunk.min.js']);
    assert.match((await p.get('/js/chunk.min.js?v=1')).text, /mine/);
    await p.get('/missing.png', { headers: { 'sec-fetch-dest': 'image' } });
    assert.match(p.out, /✓ src\/chunk\.js is in place of \/js\/chunk\.min\.js/);
    assert.doesNotMatch(p.out, /missing\.png/, 'an error page for an image is not a page you opened');
    assert.doesNotMatch((await p.get('/')).text, /chunk/);
    await p.get('/');
    assert.equal(p.out.match(/! src\/chunk\.js: no script or style on \/ has "chunk\.min\.js" in it/g).length, 1);
  });

  test('--replace finds code pasted into the page by what it says, but only if no tag matches', async (t) => {
    const s = await site(t, { '/': `<!doctype html><html><head><style>.menu { color: red }</style></head><body>
<script type="application/ld+json">{"name":"openMenu"}</script><script>function openMenu() {}</script><script>load("site.min.js")</script><script src="/site.min.js"></script></body></html>` });
    const p = await preview(t, project({ 'src/menu.js': '1', 'src/menu.css': 'a{b:c}', 'src/site.js': '2' }), [s.url, '--replace', 'src/menu.js=openMenu', '--replace', 'src/menu.css=.menu {', '--replace', 'src/site.js=site.min.js']);
    const html = (await p.get('/')).text;
    assert.match(html, /<head><link rel="stylesheet" href="\/__patchin\/menu\.css"><script src="\/__patchin\/reload/);
    assert.match(html, /<script type="application\/ld\+json">{"name":"openMenu"}<\/script><script src="\/__patchin\/menu\.js"><\/script><script>load\("site\.min\.js"\)<\/script><script src="\/__patchin\/site\.js"><\/script><\/body>/);
  });

  test('two different files with one name: each can be picked, and taking both is said', async (t) => {
    const s = await site(t, { '/': `<!doctype html><html><head></head><body>
<script src="https://a.example/v1/site.min.js"></script><script src="https://b.example/dist/site.min.js"></script><script src="https://b.example/dist/site.min.js"></script></body></html>` });
    const files = { 'src/site.js': '1' };
    const plain = await preview(t, project(files), [s.url]);
    await plain.get('/');
    assert.match(plain.out, /! The site already has 2 scripts or styles like src\/site\.js, and on \/ they run next to yours\. To swap one for yours, pick it:\n    --replace src\/site\.js=v1\/site\.min\.js\n    --replace src\/site\.js=dist\/site\.min\.js\n/);

    const one = await preview(t, project(files), [s.url, '--replace', 'src/site.js=dist/site.min.js']);
    const html = (await one.get('/')).text;
    assert.match(html, /a\.example\/v1\/site\.min\.js/);
    assert.doesNotMatch(html, /b\.example/);
    assert.doesNotMatch(one.out, /different things/); // one file in two tags is still one file

    const both = await preview(t, project(files), [s.url, '--replace', 'src/site.js=site.min.js']);
    assert.doesNotMatch((await both.get('/')).text, /example/);
    assert.match(both.out, /! src\/site\.js: "site\.min\.js" matches 2 different things on \/, and took the place of them all:\n    https:\/\/a\.example\/v1\/site\.min\.js\n    https:\/\/b\.example\/dist\/site\.min\.js\n/);
  });

  test('a plain script stays one: what it declares is there for the others, in the preview and in build', async (t) => {
    const s = await site(t);
    const analytics = 'window.queue = [];\nfunction track(name) { queue.push(name); }\nfunction neverCalledHere() { return 1; }\nclass Menu { open = false }\nvar count = 1;\n';
    const dir = project({ 'src/analytics.js': analytics, 'src/util.js': 'export const twice = (n) => n * 2;', 'src/hidden.js': 'export {};\nvar secret = 1;', 'src/lib.js': '(function (r, f) { typeof module === "object" ? (module.exports = f()) : (r.Lib = f()); })(this, function () { return 7; });' });
    // What a script after this one would find.
    const after = (code, expression) => {
      const page = vm.createContext({});
      page.window = page;
      vm.runInContext(code, page);
      return vm.runInContext(expression, page);
    };
    const uses = 'track("x"); [queue.length, neverCalledHere(), new Menu().open, count].join()';
    const p = await preview(t, dir, [s.url]);
    const served = async (name) => (await p.get(`/__patchin/${name}`)).text;
    assert.equal(after(await served('analytics.js'), uses), '1,1,false,1');
    assert.equal(after(await served('hidden.js'), 'typeof secret'), 'undefined', 'an export makes it a module, with its own scope');
    assert.equal(after(await served('lib.js'), 'Lib'), 7);

    // An import turns it into a bundle, and taking that out turns it back.
    write(dir, { 'src/analytics.js': `import { twice } from "./util.js";\n${analytics}window.four = twice(2);` });
    await until(async () => /twice/.test(await served('analytics.js')), 'the rebuild');
    assert.equal(after(await served('analytics.js'), 'four + typeof track'), '4undefined');
    write(dir, { 'src/analytics.js': analytics });
    // (A save can be caught halfway, as an empty file: wait for the whole one.)
    await until(async () => /^(?!.*twice).*class Menu/s.test(await served('analytics.js')), 'the rebuild');
    assert.equal(after(await served('analytics.js'), uses), '1,1,false,1');

    assert.equal((await run(dir, ['build'])).code, 0);
    const built = fs.readFileSync(path.join(dir, 'dist/analytics.js'), 'utf8');
    assert.equal(after(built, uses), '1,1,false,1');
    assert.ok(built.length < analytics.length, 'still minified');
  });

  test('code copied with its <script> or <style> tags: says to take them out', async (t) => {
    const s = await site(t);
    const dir = project({ 'src/a.js': '<!-- Analytics -->\n<script>\nvar a = 1;\n</script>\n', 'src/b.css': '<style type="text/css">\n.b { color: red }\n</style>\n' });
    const p = await preview(t, dir, [s.url]);
    const { errors } = await p.state();
    assert.deepEqual(errors.map((e) => e.at), ['src/a.js:2:1', 'src/b.css:1:1']);
    assert.match(errors[1].text, /This is an HTML tag\. Take the <style> and <\/style> tags out/);
    assert.match((await run(dir, ['build'])).out, /^✗ src\/a\.js:2:1: This is an HTML tag\. Take the <script>.*\n✗ src\/b\.css:1:1: This is an HTML tag\. Take the <style>/);
    write(dir, { 'src/a.js': 'var a = 1;\n', 'src/b.css': '.b { color: red }\n' });
    await until(async () => !(await p.state()).errors.length, 'the errors to clear');
  });

  test('a copy that\'s commented out is not the one that runs', async (t) => {
    const s = await site(t, { '/': '<!doctype html><html><head></head><body><!-- old: <script>\nfunction openMenu() { old() }\n</script> --><script>\nif (a <!--b) openMenu();\nfunction openMenu() {}\n</script></body></html>' });
    const p = await preview(t, project({ 'src/menu.js': '1' }), [s.url, '--replace', 'src/menu.js=function openMenu']);
    const html = (await p.get('/')).text;
    assert.match(html, /<body><!-- old: <script>\nfunction openMenu\(\) \{ old\(\) \}\n<\/script> --><script src="\/__patchin\/menu\.js"><\/script><\/body>/);
  });

  test('pasted code next to a file with the same code: both run, and it says how to swap', async (t) => {
    const menu = 'function openMenu() { document.body.classList.add("open") }\ndocument.querySelector(".menu").onclick = openMenu;\n';
    const s = await site(t, { '/': `<!doctype html><html><head></head><body><script>\n${menu}</script><script>other(1)</script></body></html>` });
    const dir = project({ 'src/site.js': `${menu}// my change\n` });
    const p = await preview(t, dir, [s.url]);
    const [, text] = p.out.match(/! The code in src\/site\.js is also pasted into \/, so both run\. To swap it for yours: --replace '([^']+)'/);
    const swapped = await preview(t, dir, [s.url, '--replace', text]);
    assert.match((await swapped.get('/')).text, /<body><script src="\/__patchin\/site\.js"><\/script><script>other\(1\)<\/script><\/body>/);
    assert.doesNotMatch(swapped.out, /both run/);
  });

  test('text with the site\'s own address in it still matches', async (t) => {
    const own = await site(t, { '/': (req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><html><body><script src="http://${req.headers.host}/js/a.js"></script><a href="http://${req.headers.host}/x">x</a></body></html>`); } });
    const p = await preview(t, project({ 'src/a.js': '1' }), [own.url, '--replace', `src/a.js=${own.url}/js/a.js`]);
    assert.match((await p.get('/')).text, /<script src="\/__patchin\/a\.js"><\/script><a href="\/x">/);
  });

  test('a swap that would lose code, or that names text outside the tags, says so', async (t) => {
    const s = await site(t, { '/': '<!doctype html><html><head></head><body><!-- Menu code --><script>\nmenu();\nfaq();\nprices();\nfooter();\n</script></body></html>' });
    const dir = project({ 'src/menu.js': 'menu(2);', 'src/other.js': '1' });
    const p = await preview(t, dir, [s.url, '--replace', 'src/menu.js=faq()', '--replace', 'src/other.js=Menu code']);
    assert.match(p.out, /✓ src\/menu\.js is in place of pasted code, 4 lines: menu\(\); \(checked on \/\)\. Your file is different from it\.\n  Yours has 1 line\. The swap takes out the whole script/);
    assert.match(p.out, /! src\/other\.js: no script or style on \/ has "Menu code" in it, .*outside the tags.*\n  To see what's there: patchin pull http:\/\/127/);
  });

  test('files come in a compression the browser asked for', async (t) => {
    const css = 'a { color: red }';
    const s = await site(t, {
      '/s.css': (req, res) => {
        const ok = req.headers['accept-encoding'] || '';
        const [name, body] = /br/.test(ok) ? ['br', zlib.brotliCompressSync(css)] : /gzip/.test(ok) ? ['gzip', zlib.gzipSync(css)] : ['identity', css];
        res.writeHead(200, { 'content-type': 'text/css', 'content-encoding': name });
        res.end(body);
      }
    });
    const p = await preview(t, project({ 'src/a.js': '1' }), [s.url]);
    const as = async (accept) => (await p.get('/s.css', { headers: accept ? { 'accept-encoding': accept } : {} })).headers['content-encoding'];
    assert.deepEqual([await as('gzip, deflate'), await as('gzip, deflate, br, zstd'), await as('br;q=0, gzip'), await as()], ['gzip', 'br', 'gzip', 'identity']);
    assert.equal((await p.get('/s.css')).text, css);
  });

  test('warns when your file runs next to the site\'s own copy of it', async (t) => {
    const s = await site(t, { '/': HOME.replace('</body>', '<script src="https://cdn.example/v3/site.min.js?x=1"></script></body>') });
    const p = await preview(t, project({ 'src/site.js': '1' }), [s.url]);
    await p.get('/');
    assert.match(p.out, /! The site already loads its own site\.min\.js, so on \/ both run\. To swap it for yours: --replace src\/site\.js=site\.min\.js/);
    const named = await preview(t, project({ 'src/main.js': '1', 'patchin.config.json': { site: s.url, entries: { site: { src: 'src/main.js' } } } }), []);
    await named.get('/');
    assert.match(named.out, /--replace src\/main\.js=site\.min\.js/, 'by the name in the config too');
  });

  test('everything else goes through: forms, logins, byte ranges, files', async (t) => {
    const png = Buffer.from([0x89, 0x50, 0, 255, 254, 10, 13, 0]);
    const s = await site(t, {
      '/login': (req, res) => { res.writeHead(303, { location: `${s.url}/account?a=1#top`, 'set-cookie': ['sid=1; Domain=example.com; Path=/; Secure; HttpOnly; SameSite=None', 'b=2'] }); res.end(); },
      '/away': (req, res) => { res.writeHead(302, { location: 'https://other.example/x' }); res.end(); },
      '/a.png': (req, res) => { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=31536000' }); res.end(png); },
      '/v.mp4': (req, res) => { res.writeHead(206, { 'content-range': 'bytes 2-3/8', 'content-type': 'video/mp4' }); res.end(png.subarray(2, 4)); }
    });
    const p = await preview(t, project({ 'src/a.js': '1' }), [s.url]);
    const own = `http://${p.host}:${p.port}`;
    const login = await p.get('/login', { method: 'POST', body: 'user=me', headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: 'old=1', origin: own, referer: `${own}/sign-in?x=1`, 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '1.2.3.4' } });
    const got = s.seen.at(-1);
    assert.deepEqual([got.method, got.body, got.headers.cookie, got.headers.origin, got.headers.referer, got.headers.host], ['POST', 'user=me', 'old=1', s.url, `${s.url}/sign-in?x=1`, new URL(s.url).host]);
    assert.ok(!Object.keys(got.headers).some((k) => /^(cf-|x-forwarded)/.test(k)));
    assert.deepEqual([login.status, login.headers.location], [303, '/account?a=1#top']);
    assert.deepEqual(login.headers['set-cookie'], ['sid=1; Path=/; HttpOnly; SameSite=Lax', 'b=2']);
    assert.equal((await p.get('/away')).headers.location, 'https://other.example/x');
    const img = await p.get('/a.png');
    assert.deepEqual(img.raw, png);
    assert.equal(img.headers['cache-control'], 'no-store', 'the next site on this port must not get this one\'s files');
    const part = await p.get('/v.mp4', { headers: { range: 'bytes=2-3' } });
    assert.deepEqual([part.status, part.headers['content-range'], part.raw.length, s.seen.at(-1).headers.range], [206, 'bytes 2-3/8', 2, 'bytes=2-3']);
    await p.get('/a.png', { method: 'POST', headers: { origin: 'https://evil.example' } });
    assert.equal(s.seen.at(-1).headers.origin, 'https://evil.example', 'only our own pages speak as the site');
  });

  test('pages keep their bytes, whatever the encoding or compression; fragments are left alone', async (t) => {
    const latin = Buffer.concat([Buffer.from('<!doctype html><html><head></head><body>caf'), Buffer.from([0xe9]), Buffer.from('</body></html>')]);
    const s = await site(t, {
      '/latin': (req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' }); res.end(latin); },
      '/br': (req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'br' }); res.end(zlib.brotliCompressSync(HOME.replace('Home', 'Zażółć 🎉'))); },
      '/gzip': (req, res) => { res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }); res.end(zlib.gzipSync(HOME)); },
      '/part': '<li>one</li>',
      '/bare': '<!doctype html><title>x</title><p>no head or body tags'
    });
    const p = await preview(t, project({ 'src/a.js': '1', 'src/b.css': 'a{b:c}' }), [s.url]);
    assert.ok((await p.get('/latin')).raw.includes(Buffer.from([0x66, 0xe9, 0x3c])));
    assert.match((await p.get('/br')).text, /Zażółć 🎉[\s\S]*\/a\.js/);
    assert.match((await p.get('/gzip')).text, /\/a\.js/);
    assert.equal((await p.get('/part')).text, '<li>one</li>');
    assert.match((await p.get('/bare')).text, /^<!doctype html><script src="\/__patchin\/reload\.js"><\/script>\n<link[^>]+>\n<title>x<\/title><p>no head or body tags<script/);
    const head = await p.get('/', { method: 'HEAD' });
    assert.deepEqual([head.status, head.text], [200, '']);
  });

  test('the site\'s own rules and links don\'t get in the way', async (t) => {
    const s = await site(t, {
      '/': (req, res) => {
        res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': "script-src 'none'", 'strict-transport-security': 'max-age=99', 'x-kept': 'yes' });
        const at = s.url.replace('http:', '');
        res.end(`<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'"></head><body><a href="${s.url}/about">a</a><a href="${s.url}">h</a><a href="${at}?q">q</a><a href="${s.url}0/x">other port</a></body></html>`);
      }
    });
    const p = await preview(t, project({ 'src/a.js': '1' }), [s.url]);
    const r = await p.get('/');
    assert.deepEqual([r.headers['content-security-policy'], r.headers['strict-transport-security'], r.headers['x-kept']], [undefined, undefined, 'yes']);
    assert.doesNotMatch(r.text, /http-equiv/);
    assert.ok(r.text.includes(`<a href="/about">a</a><a href="/">h</a><a href="/?q">q</a><a href="${s.url}0/x">other port</a>`), r.text);
    assert.equal((await p.get('/sw.js', { headers: { 'service-worker': 'script' } })).status, 404);
  });

  test('private: only this computer, only addresses it gave out, and no cookies on plain localhost', async (t) => {
    const s = await site(t, { '/set': (req, res) => { res.setHeader('set-cookie', 'a=1'); res.end('ok'); } });
    const p = await preview(t, project({ 'src/a.js': '1' }), [s.url]);
    assert.equal((await p.get('/', { as: 'evil.example' })).status, 403);
    assert.equal((await p.get('http://evil.example/')).status, 400);
    assert.equal((await p.get('//evil.example/x')).status, 404, 'a path on the site, not another host');
    const plain = await p.get('/set', { as: 'localhost', headers: { cookie: 'other-project=secret' } });
    assert.equal(plain.text, 'ok');
    assert.equal(plain.headers['set-cookie'], undefined);
    assert.equal(s.seen.at(-1).headers.cookie, undefined);
    assert.equal((await p.get('/__patchin/state')).headers['access-control-allow-origin'], undefined);
    assert.equal((await p.get('/__patchin/..%2f..%2fpackage.json')).status, 404);
    const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal);
    if (lan) {
      const err = await new Promise((r) => http.get({ host: lan.address, port: p.port }, () => r(null)).on('error', r));
      assert.equal(err?.code, 'ECONNREFUSED');
    }
  });

  test('a site that hangs up on a connection it kept open: asked again, but nothing is sent twice', async (t) => {
    const used = new WeakSet();
    const posts = [];
    const s = await site(t, { '/': (req, res) => {
      if (used.has(req.socket)) return req.socket.destroy();
      used.add(req.socket);
      if (req.method === 'POST') posts.push(req.url);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(HOME);
    } });
    const p = await preview(t, project({ 'src/a.js': '1' }), [s.url]);
    for (let i = 0; i < 6; i++) assert.equal((await p.get('/')).status, 200);
    for (let i = 0; i < 3; i++) assert.equal((await p.get(`/?post=${i}`, { method: 'POST', body: 'a=1' })).status, 200);
    assert.deepEqual(posts, ['/?post=0', '/?post=1', '/?post=2']);
    // The same between cloudflared and the preview: this end must not be the first to hang up.
    assert.equal((await p.get('/')).headers['keep-alive'], 'timeout=120');
  });

  test('a dead site gives a page that says so', async (t) => {
    const s = await site(t, { '/gone': (req, res) => res.destroy() });
    const p = await preview(t, project({ 'src/a.js': '1' }), [s.url]);
    const r = await p.get('/gone');
    assert.equal(r.status, 502);
    assert.match(r.text, /Couldn&#39;t load|Couldn't load/);
  });

  test('CSS and images that your code imports come along; site paths stay the site\'s', async (t) => {
    const s = await site(t);
    const dir = project({ 'src/a.js': 'import "./a.css"; import pic from "./dot.png"; console.log(pic)', 'src/a.css': '.x { background: url(./dot.png) } .y { background: url(/images/theirs.png) }', 'src/dot.png': Buffer.from([1, 2, 3]) });
    const p = await preview(t, dir, [s.url]);
    const html = (await p.get('/')).text;
    assert.deepEqual(tags(html).slice(1), ['<link rel="stylesheet" href="a.imported.css">', '<script src="a.js" defer>']);
    const css = (await p.get('/__patchin/a.imported.css')).text;
    assert.match(css, /url\(\/images\/theirs\.png\)/);
    const [, pic] = css.match(/url\("?(\/__patchin\/dot-\w+\.png)"?\)/);
    const got = await p.get(pic);
    assert.deepEqual([...got.raw], [1, 2, 3]);
    assert.equal(got.headers['content-type'], 'image/png');
    assert.ok((await p.get('/__patchin/a.js')).text.includes(pic));
  });
});

describe('the config file', { concurrency: 6 }, () => {
  test('--save remembers, and then the name alone is enough', async (t) => {
    const s = await site(t);
    const dir = project({ 'src/a.js': '1' });
    await preview(t, dir, [`${s.url}/about?x=1`, '--save']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'patchin.config.json'))), { site: s.url });
    const p = await preview(t, dir, []);
    assert.match((await p.get('/')).text, /\/a\.js/);
    assert.match((await run(dir, [s.url, '--save'])).out, /patchin\.config\.json is already here/);

    const other = project({ 'src/a.js': '1' });
    await preview(t, other, [s.url, '--replace', 'src/a.js=a.min.js', '--save']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(other, 'patchin.config.json'))).entries, { 'a.js': { src: 'src/a.js', replaces: 'a.min.js' } });
  });

  test('pages with a wildcard, code loaded by other code, defer off', async (t) => {
    const s = await site(t, { '/blog/one': HOME });
    const dir = project({
      'src/post.js': '1', 'src/can.js': '2', 'src/boot.js': '3', 'src/s.css': 'a{b:c}',
      'patchin.config.json': {
        site: s.url,
        entries: {
          boot: { src: 'src/boot.js', placement: 'head', defer: false },
          'site-styles': { src: 'src/s.css', placement: 'head' },
          post: { src: 'src/post.js', placement: 'footer', page: '/blog/*', attributes: { 'data-can': '{url:can}', 'data-gone': '{url:nothing}' } },
          can: { src: 'src/can.js', placement: 'none', esbuild: { banner: { js: '/* can */' } } }
        }
      }
    });
    const p = await preview(t, dir, []);
    assert.deepEqual(tags((await p.get('/blog/one')).text).slice(1), ['<script src="boot.js">', '<link rel="stylesheet" href="site-styles.css">', '<script src="post.js" data-can="can.js" defer>']);
    assert.doesNotMatch((await p.get('/')).text, /post\.js/);
    assert.match((await p.get('/__patchin/can.js')).text, /^\/\* can \*\//);
  });

  test('mistakes are named', async () => {
    const at = 'http://127.0.0.1:9';
    const bad = async (config, files = { 'a.js': '1' }) => (await run(project({ 'patchin.config.json': config, ...files }), [])).out;
    assert.match(await bad('{ nope'), /✗ patchin\.config\.json isn't valid JSON/);
    assert.match(await bad({ site: at, entries: { a: {} } }), /"a": needs "src"/);
    assert.match(await bad({ site: at, entries: { a: { src: 'b.js' } } }), /"a": no file at b\.js/);
    assert.match(await bad({ site: at, entries: { a: { src: 'a.js', placement: 'top' } } }), /"placement" must be/);
    assert.match(await bad({ site: at, entries: { a: { src: 'a.js', page: 'about' } } }), /"page" must start with "\/"/);
    assert.match(await bad({ site: at, entries: { a: { src: 'a.js', replaces: '*' } } }), /"replaces" must be text/);
    assert.match(await bad({ entries: { a: { src: 'a.js' } } }), /Which site\? patchin <url>/);
    assert.match(await bad({ site: at }, { 'src/a.js': '1', 'src/a.ts': '2' }), /src\/a\.js and src\/a\.ts would both be served as a\.js/);
  });
});

describe('pull', { concurrency: 6 }, () => {
  const PAGE = `<!doctype html><html><head>
<link rel="stylesheet" href="/css/site.css"><link rel="icon" href="/x.ico">
<style>\n.hero { background: url(img/hero.png) }\n.café { color: red }\n</style>
<script type="application/ld+json">{"a":1}</script>
</head><body>
<!-- old <script>track("no")</script> -->
<!-- Analytics -->
<script>
window.queue = window.queue || [];
function track(name) { queue.push(name + " & more"); }
</script>
<!-- Site menu -->
<script defer>
  (function () {
    track("menu");
  })();
</script>
<script type="module">\nimport { x } from "./js/x.js";\nimport confetti from "https://cdn.example/confetti.js";\nconfetti(x);\n</script>
<script src="/js/site.min.js?v=2&amp;x=1"></script></body></html>`;
  const pages = {
    '/shop/': PAGE,
    '/css/site.css': (req, res) => { res.writeHead(200, { 'content-type': 'text/css' }); res.end('@import "base.css";\n.a { background: url("../img/a.png") }'); },
    '/js/site.min.js': (req, res) => { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end('window.site=1;'.repeat(100)); }
  };
  const config = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'patchin.config.json'), 'utf8'));
  const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');

  test('lists a page\'s code; saves what you pick, exactly; and the preview runs that instead', async (t) => {
    const s = await site(t, pages);
    const dir = project();
    const list = await run(dir, ['pull', `${s.url}/shop/`]);
    assert.equal(list.code, 0);
    assert.match(list.out, /Pasted into the page\n +1  style +lines 3-6 +in <head>  \.hero .*\n +2  script +lines 11-14 +in <body>  Analytics: window\.queue.*\n +3  script +lines 16-20 +in <body>  Site menu: track\("menu"\);\n +4  script +lines 21-25/);
    assert.match(list.out, /Loaded from a file\n +5  style   \/css\/site\.css\n +6  script  \/js\/site\.min\.js\?v=2&x=1\n/);
    assert.deepEqual(fs.readdirSync(dir), [], 'looking changes nothing');

    const got = await run(dir, ['pull', `${s.url}/shop/`, '1', '2', '3', '4', '5', '6']);
    assert.equal(got.code, 0, got.out);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'src')).sort(), ['analytics.js', 'pasted-script-4.js', 'pasted-style-1.css', 'site-menu.js', 'site.css', 'site.js']);
    assert.equal(read(dir, 'src/analytics.js'), 'window.queue = window.queue || [];\nfunction track(name) { queue.push(name + " & more"); }\n');
    assert.equal(read(dir, 'src/site-menu.js'), '  (function () {\n    track("menu");\n  })();\n');
    assert.equal(read(dir, 'src/pasted-style-1.css'), '.hero { background: url(/shop/img/hero.png) }\n.café { color: red }\n');
    assert.equal(read(dir, 'src/site.css'), `@import "${s.url}/css/base.css";\n.a { background: url("/img/a.png") }\n`);
    assert.match(got.out, /✓ src\/site\.js +\/js\/site\.min\.js\?v=2&x=1\n  This one is minified/);
    assert.equal(got.out.match(/minified/g).length, 1);

    const p = await preview(t, dir, [`${s.url}/shop/`]);
    assert.doesNotMatch(p.out, /!|✗/);
    const html = (await p.get('/shop/')).text;
    assert.equal(html.match(/__patchin\/(?!reload)/g).length, 6);
    assert.match(html, /<!-- Site menu -->\n<script src="\/__patchin\/site-menu\.js"><\/script>\n<script type="module" src="\/__patchin\/pasted-script-4\.js">/);
    assert.match(html, /ld\+json">{"a":1}/);
    const mod = (await p.get('/__patchin/pasted-script-4.js')).text;
    assert.match(mod, /from "\/shop\/js\/x\.js"/);
    assert.match(mod, /from "https:\/\/cdn\.example\/confetti\.js"/);
  });

  // A page whose pasted code can be changed, as if someone had published.
  async function published(t, first) {
    const now = { live: [first] };
    const s = await site(t, Object.fromEntries(['/', '/about'].map((at) => [at, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><body>\n${now.live.map((c) => `<script>\r\n  ${c.trim().replaceAll('\n', '\r\n  ')}\r\n</script>`).join('\n')}</body></html>`);
    }])));
    return Object.assign(now, { url: s.url });
  }
  const FILE = 'src/pasted-script-1.js';
  const OLD = 'function openMenu(data) { show(data.items); }\ntrack("é");\n';
  const FIXED = 'function openMenu(data) { show(data.items); }\ntrack("é", {});\n';
  const count = (p, what) => p.out.split(what).length - 1;

  test('publishing: says when the fix is live, on whichever page, and again after the next one', async (t) => {
    const s = await published(t, OLD);
    const dir = project();
    assert.equal((await run(dir, ['pull', s.url, '1'])).code, 0);
    const p = await preview(t, dir, []);
    await p.get('/');
    assert.match(p.out, /✓ src\/pasted-script-1\.js is in place of pasted code, 2 lines: .* \(checked on \/\)\. The site has the same code as your file\n/);
    write(dir, { [FILE]: FIXED });
    await p.get('/');
    assert.equal(count(p, 'is live'), 0);
    s.live = [FIXED];
    await p.get('/about');
    await p.get('/about');
    await p.get('/');
    assert.equal(count(p, `✓ ${FILE} is live: what the site has on /about is the same as your file.\n`), 1);
    assert.equal(count(p, 'is live'), 1);
    // Edited and published before any page was opened.
    write(dir, { [FILE]: `${FIXED}more();\n` });
    s.live = [`${FIXED}more();\n`];
    await p.get('/');
    assert.equal(count(p, 'is live'), 2);
    assert.doesNotMatch(p.out, /^!/m);
  });

  test('publishing gone wrong: next to the old code, or twice, or not at all', async (t) => {
    const s = await published(t, OLD);
    const dir = project({ [FILE]: FIXED });
    const p = await preview(t, dir, [s.url, '--replace', `${FILE}=function openMenu`]);
    assert.match(p.out, /\(checked on \/\)\. Your file is different from it\n/);
    s.live = [OLD, FIXED];
    await p.get('/');
    assert.match(p.out, /! src\/pasted-script-1\.js: your code is on \/, but the old code is still there too, so both run on the live site\. Take this out:\n    pasted code, 2 lines: function openMenu/);
    s.live = [FIXED, FIXED];
    await p.get('/');
    assert.match(p.out, /! src\/pasted-script-1\.js: \/ has the same code as your file 2 times, so it runs 2 times on the live site, and once in the preview\. Unless that's on purpose, leave one\./);
    assert.equal(count(p, 'is live'), 0);
    s.live = ['other();'];
    await p.get('/');
    assert.match(p.out, /! src\/pasted-script-1\.js: no script or style on \/ has "function openMenu" in it/);
    s.live = [FIXED];
    await p.get('/');
    assert.equal(count(p, 'is live'), 1);
  });

  test('a fix to the very line that "replaces" looks for: says so, with text that works', async (t) => {
    const s = await published(t, OLD);
    const changed = OLD.replace('openMenu(data)', 'openMenu(data = {})');
    const dir = project({ [FILE]: changed });
    const args = (text) => [s.url, '--replace', `${FILE}=${text}`];
    const p = await preview(t, dir, args('openMenu(data)'));
    s.live = [OLD, changed];
    await p.get('/');
    assert.match(p.out, /but the old code is still there too/);
    s.live = [changed];
    await p.get('/');
    const [, text] = p.out.match(/is live: .*\n  But "openMenu\(data\)" isn't in it any more, so your next changes won't show here\. Use this as its "replaces" from now on:\n    (.+)\n/);
    // Started again after publishing: the same news, and the new text works.
    assert.match((await preview(t, dir, args('openMenu(data)'))).out, /is live: .*\n  But "openMenu/);
    const again = await preview(t, dir, args(text));
    assert.match(again.out, /The site has the same code as your file\n/);
    write(dir, { [FILE]: `${changed}next();\n` });
    assert.match((await again.get('/')).text, /<body>\n<script src="\/__patchin\/pasted-script-1\.js"><\/script><\/body>/);
  });

  test('adds to what\'s here: files already loading keep loading, settings stay, nothing is overwritten', async (t) => {
    const s = await site(t, pages);
    const dir = project({ 'src/mine.js': 'import "./part.js"', 'src/part.js': '1', 'src/pages/about.js': '2' });
    const first = await run(dir, ['pull', `${s.url}/shop/`, '2']);
    assert.match(first.out, /since they were here already: src\/mine\.js, src\/pages\/about\.js\n/);
    assert.deepEqual(config(dir), { site: s.url, entries: {
      'mine.js': { src: 'src/mine.js' }, 'pages/about.js': { src: 'src/pages/about.js', page: '/about' },
      'analytics.js': { src: 'src/analytics.js', replaces: 'window.queue = window.queue || [];' }
    } });

    write(dir, { 'src/analytics.js': 'my fix' });
    const again = await run(dir, ['pull', '/shop/', '2', '3']);
    assert.equal(again.code, 1);
    assert.match(again.out, /src\/analytics\.js is already here, and may have your changes in it/);
    assert.equal(read(dir, 'src/analytics.js'), 'my fix');
    assert.ok(!fs.existsSync(path.join(dir, 'src/site-menu.js')), 'all or nothing');

    // Moved away, as it says: a fresh copy, with what was set for it.
    write(dir, { 'patchin.config.json': { ...config(dir), note: 'kept', entries: { ...config(dir).entries, 'analytics.js': { ...config(dir).entries['analytics.js'], page: '/shop' } } } });
    fs.renameSync(path.join(dir, 'src/analytics.js'), path.join(dir, 'old.txt'));
    assert.equal((await run(dir, ['pull', '/shop/', '2'])).code, 0);
    assert.equal(config(dir).entries['analytics.js'].page, '/shop');
    assert.equal(config(dir).note, 'kept');
    assert.match(read(dir, 'src/analytics.js'), /function track/);
  });

  test('pages in another encoding, names that are taken, and mistakes', async (t) => {
    const s = await site(t, {
      ...pages,
      '/old': (req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=iso-8859-1' }); res.end(Buffer.from('<!doctype html><!-- Site --><script>say("café")</script><!-- End of site --><script>say("two things")</script><script>same()</script><script>same()</script><script>part()</script><script>part(); more()</script>', 'latin1')); },
      '/away': (req, res) => { res.writeHead(302, { location: 'http://localhost:1/' }); res.end(); },
      '/empty': '<!doctype html><p>Nothing</p>'
    });
    const dir = project({ 'src/site.ts': '1' });
    const got = await run(dir, ['pull', `${s.url}/old`, '1', '2']);
    assert.equal(got.code, 0, got.out);
    assert.equal(read(dir, 'src/site-2.js'), 'say("café")\n');
    assert.equal(read(dir, 'src/pasted-script-2.js'), 'say("two things")\n', 'a comment that ends something names nothing');

    const says = async (...args) => { const r = await run(project(), ['pull', ...args]); assert.equal(r.code, 1); return r.out; };
    assert.match(await says(), /Which page\? patchin pull <url>/);
    assert.match(await says(`${s.url}/old`, '9'), /There's no 9: the list goes from 1 to 5/);
    assert.match(await says(`${s.url}/old`, 'menu'), /numbers from its list \(got "menu"\)/);
    assert.match(await says(`${s.url}/gone`), /answered 404/);
    assert.match(await says(`${s.url}/empty`), /No scripts or styles/);
    assert.match((await run(dir, ['pull', 'http://localhost:1/x', '1'])).out, /Couldn't reach/);
    assert.match(await says(`${s.url}/old`, '5', '4'), /Nothing saved: number 4 can't be swapped by itself/);
    // The same code twice is one thing: listed once, swapped, and run once.
    assert.equal((await run(dir, ['pull', `${s.url}/old`, '3'])).code, 0);
    const p = await preview(t, dir, [`${s.url}/old`]);
    const html = (await p.get('/old')).text;
    assert.doesNotMatch(html, /same\(\)/);
    assert.equal(html.match(/pasted-script-3\.js/g).length, 1);
  });
});

describe('starting and stopping', { concurrency: 6 }, () => {
  test('a taken port or a bad one: says so and exits', async (t) => {
    const s = await site(t);
    const dir = project({ 'src/a.js': '1' });
    const port = new URL(s.url).port;
    const taken = await run(dir, [s.url, '--port', port]);
    assert.deepEqual([taken.code, taken.out], [1, `✗ Port ${port} is in use, maybe by another preview. Stop that, or add --port ${Number(port) + 1}\n`]);
    for (const bad of ['abc', '99999', '-1']) assert.equal((await run(dir, [s.url, `--port=${bad}`])).code, 1);
  });

  // On Windows, one program can't send another a Ctrl-C: it can only end it.
  test('Ctrl-C stops everything', { skip: process.platform === 'win32' && 'no way to send it on Windows' }, async (t) => {
    const s = await site(t);
    const p = await preview(t, project({ 'src/a.js': '1' }), [s.url]);
    p.child.kill('SIGINT');
    assert.equal(await p.done, 0);
  });

  test('follows the site to its real address, but not to somebody else\'s', async (t) => {
    const s = await site(t);
    const moved = await site(t, { '/': (req, res) => { res.writeHead(301, { location: `${s.url}/` }); res.end(); } });
    const dir = project({ 'src/a.js': '1' });
    assert.match((await preview(t, dir, [moved.url])).out, new RegExp(`${s.url}\\n`));
    const away = await site(t, { '/': (req, res) => { res.writeHead(302, { location: s.url.replace('127.0.0.1', 'localhost') }); res.end(); } });
    assert.match((await preview(t, dir, [away.url])).out, new RegExp(`${away.url}\\n`));
    const none = await run(dir, ['http://127.0.0.1:9/']);
    assert.equal(none.code, 1);
    assert.match(none.out, /Couldn't reach http:\/\/127\.0\.0\.1:9 /);
  });

  // The stand-in for cloudflared is a script, which Windows can't start as if it were a program.
  const skip = process.platform === 'win32' && 'no stand-in for cloudflared on Windows';
  test('--tunnel: a public link to look at the same preview, after a page that says what it is', { skip }, async (t) => {
    const s = await site(t, {
      '/login': (req, res) => { res.writeHead(401, { 'content-type': 'text/html', 'www-authenticate': 'Basic', 'set-cookie': 'session=1' }); res.end(HOME); }
    });
    const dir = project({ 'src/a.js': '1' });
    const log = path.join(dir, 'cf.log');
    const p = await preview(t, dir, [`${s.url}/about`, '--tunnel'], { FAKE_CLOUDFLARED_LOG: log });
    assert.match(p.out, /Public +https:\/\/fake-quick-words\.trycloudflare\.com\/about\n +Anyone with the link can look, while this runs\. Logins don't work on it, nor most forms\./);
    assert.equal(fs.readFileSync(log, 'utf8'), `tunnel --no-autoupdate --url http://127.0.0.1:${p.port}\n`);

    const host = 'fake-quick-words.trycloudflare.com';
    const open = (url, { headers, ...more } = {}) => p.get(url, { ...more, headers: { host, accept: 'text/html,*/*', ...headers } });
    const before = s.seen.length;
    const door = await open('/about?x="><b>');
    assert.match(door.text, /<h1>This is a preview, not the real 127\.0\.0\.1:\d+<\/h1>/);
    assert.match(door.text, /Don't type passwords/);
    assert.doesNotMatch(door.text, /<b>|__patchin\/a\.js/);
    assert.equal(door.headers['content-security-policy'], "frame-ancestors 'none'");
    // "The real site" is the real site, whatever address someone made up.
    for (const url of ['/about', '//evil.example/login', '/\\evil.example', '/@evil.example']) assert.ok((await open(url)).text.includes(`<a href="${s.url}${url}">Go to the real site`), url);
    assert.equal((await open('http://evil.example/')).status, 400);
    const [, action] = door.text.match(/<form method="post" action="([^"]+)">/);
    assert.equal((await open('/__patchin/a.js', { headers: { accept: '*/*' } })).status, 403);
    assert.equal(s.seen.length, before, 'the site hears nothing before the button');

    // Only the button opens the door, and only to this preview.
    assert.equal((await open(action, { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403);
    assert.equal((await open(action, { method: 'POST' })).status, 403);
    const button = { method: 'POST', headers: { origin: `https://${host}` } };
    assert.equal((await open('/__patchin/look?to=//evil.example', button)).headers.location, '/');
    assert.equal((await open('/__patchin/look?to=https://evil.example', button)).headers.location, '/');
    const pressed = await open(action, button);
    assert.equal(pressed.status, 303);
    assert.equal(pressed.headers.location, '/about?x="><b>');
    const cookie = `${pressed.headers['set-cookie'][0].split(';')[0]}; a=1`;

    const page = await open('/about', { headers: { cookie, authorization: 'Basic x' } });
    assert.match(page.text, /\/a\.js/);
    assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal(s.seen.at(-1).headers.cookie, undefined);
    assert.equal(s.seen.at(-1).headers.authorization, undefined);
    const login = await open('/login', { headers: { cookie } });
    assert.equal(login.headers['www-authenticate'], undefined);
    assert.equal(login.headers['set-cookie'], undefined);
    const sent = s.seen.length;
    const form = await open('/login', { method: 'POST', body: 'password=x', headers: { cookie, origin: `https://${host}` } });
    assert.equal(form.status, 403);
    assert.match(form.text, /for looking only, so nothing was sent/);
    assert.equal(s.seen.length, sent);

    // None of that on your own computer.
    assert.equal((await p.get('/login', { method: 'POST', body: 'password=x', headers: { cookie: 'a=1' } })).headers['set-cookie'][0], 'session=1');
    assert.equal(s.seen.at(-1).headers.cookie, 'a=1');
  });

  test('--tunnel: the link is shown once it works, and nothing here asks for it too early', { skip }, async (t) => {
    const s = await site(t);
    const dir = project({ 'src/a.js': '1' });
    const log = path.join(dir, 'net.log');
    const p = await preview(t, dir, [s.url, '--tunnel'], { FAKE_NET_LOG: log });
    assert.match(p.out, /Public +https:\S+\n +Anyone/);
    // Both of the name's servers have it, and the link answered, before it was printed.
    const steps = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual(steps.slice(-2), ['192.0.2.2 knows fake-quick-words.trycloudflare.com', '200 from 192.0.2.9']);
    assert.equal(steps.filter((l) => /^530/.test(l)).length, 1);
    assert.ok(!steps.some((l) => /^asked the system/.test(l)), steps.join('\n'));

    // Ctrl-C while it waits takes cloudflared down too.
    const pids = path.join(dir, 'pid');
    const waits = start(dir, [s.url, '--tunnel', '--port', '0'], { FAKE_NET: 'never', FAKE_CLOUDFLARED_PID: pids });
    await until(() => fs.existsSync(pids) && /Open/.test(waits.out), 'cloudflared to start');
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(waits.out, /Public/);
    waits.child.kill('SIGINT');
    assert.equal(await waits.done, 0);
    const pid = Number(fs.readFileSync(pids, 'utf8'));
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 'cloudflared to stop');
  });

  test('--tunnel: a warning if it stops, and what to do if it can\'t start', { skip }, async (t) => {
    const s = await site(t);
    const dir = project({ 'src/a.js': '1' });
    // On a network where the link can't be checked, it's printed anyway, with a word about it.
    const dies = await preview(t, dir, [s.url, '--tunnel'], { FAKE_CLOUDFLARED_DIES: '1', FAKE_NET: 'blocked' });
    assert.match(dies.out, /Public +https:\S+\n +It may take a minute to start working\.\n +Anyone/);
    await until(() => /! The public link has stopped working/.test(dies.out), 'the warning');
    assert.equal((await dies.get('/')).status, 200, 'the local preview carries on');

    const missing = await run(dir, [s.url, '--tunnel', '--port', '0'], { PATCHIN_CLOUDFLARED: path.join(dir, 'nope') });
    assert.equal(missing.code, 1);
    assert.match(missing.out, /--tunnel needs cloudflared \(free, no account\): brew install cloudflared/);
    const down = await run(dir, [s.url, '--tunnel', '--port', '0'], { FAKE_CLOUDFLARED_FAIL: '1' });
    assert.equal(down.code, 1);
    assert.match(down.out, /cloudflared stopped before the link was up:[\s\S]*no such host/);
  });

  test('build writes the same code, minified', async () => {
    const dir = project({ 'src/site.js': 'import { hi } from "./util.js"; hi("a long name")', 'src/util.js': 'export function hi(someone) { console.log("hi", someone) }', 'src/look.css': 'body {\n  color: red;\n}', 'src/pages/about.js': '1' });
    const ok = await run(dir, ['build']);
    assert.equal(ok.code, 0);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'dist')).sort(), ['look.css', 'pages-about.js', 'site.js']);
    assert.equal(fs.readFileSync(path.join(dir, 'dist/look.css'), 'utf8'), 'body{color:red}\n');
    assert.match(ok.out, /dist\/site\.js +\d+ B/);
    write(dir, { 'src/util.js': 'export const = 1' });
    fs.rmSync(path.join(dir, 'dist'), { recursive: true });
    const bad = await run(dir, ['build']);
    assert.equal(bad.code, 1);
    assert.match(bad.out, /✗ src\/util\.js:1:14: /);
    assert.ok(!fs.existsSync(path.join(dir, 'dist')), 'all or nothing');
  });

  test('help, version, and mistakes on the command line', async () => {
    const dir = project();
    const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
    assert.deepEqual(await run(dir, ['--version']), { code: 0, out: `${version}\n` });
    assert.equal((await run(dir, ['--help'])).code, 0);
    const none = await run(dir, []);
    assert.equal(none.code, 1);
    assert.match(none.out, /patchin <url> \[files\.\.\.\]/);
    assert.match((await run(dir, ['--nope'])).out, /^✗ Unknown option '--nope'\. See patchin --help\n$/);
    assert.match((await run(dir, ['example.com'])).out, /No code here to load/);
    assert.match((await run(dir, ['example.com', 'gone.js'])).out, /no file at gone\.js/);
    assert.match((await run(dir, ['example.com', '--replace', 'x'])).out, /--replace needs <file>=<text>/);
  });
});

test('local names and cookies', () => {
  assert.equal(localName('https://My-Site.webflow.io'), 'my-site-webflow-io.localhost');
  assert.equal(localName('http://localhost:3000'), 'localhost-3000.localhost');
  assert.ok(localName(`https://${'a'.repeat(62)}.${'b'.repeat(20)}.com`).length <= 73);
  assert.equal(localCookie('__Host-sid=1; Path=/; Secure; SameSite=None'), '__Host-sid=1; Path=/; Secure; SameSite=None');
  assert.equal(localCookie('secure=domain=x; Partitioned; Secure'), 'secure=domain=x');
});
