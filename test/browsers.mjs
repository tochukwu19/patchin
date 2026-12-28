// The preview in a real browser: `node test/browsers.mjs safari` (or firefox, chrome). It opens the link
// the command prints, then saves files and watches the page. Talks WebDriver to the browser's own
// driver, which has to be installed: safaridriver, geckodriver or chromedriver.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BROWSERS = {
  safari: { driver: 'safaridriver', args: (port) => ['--port', port], wants: { browserName: 'safari' } },
  firefox: { driver: 'geckodriver', dir: process.env.GECKOWEBDRIVER, args: (port) => ['--port', port], wants: { browserName: 'firefox', 'moz:firefoxOptions': { args: ['-headless'] } } },
  chrome: { driver: 'chromedriver', dir: process.env.CHROMEWEBDRIVER, args: (port) => [`--port=${port}`], wants: { browserName: 'chrome', 'goog:chromeOptions': { args: ['--headless=new'] } } }
};
const name = process.argv[2];
const browser = BROWSERS[name];
if (!browser) {
  console.error(`Which browser? ${Object.keys(BROWSERS).join(', ')}`);
  process.exit(1);
}

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'patchin-browser-')));
const save = (file, text) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const children = [];
const start = (...args) => { const child = spawn(...args); children.push(child); return child; };

async function until(check, what, seconds = 20) {
  const end = Date.now() + seconds * 1000;
  let last;
  for (;;) {
    try { last = await check(); if (last) return last; } catch (err) { last = err.message; }
    if (Date.now() > end) assert.fail(`waited ${seconds} s for ${what} (last: ${JSON.stringify(last)})`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

// The site: the second script needs a function from the first, and there's something to log in to.
const site = http.createServer((req, res) => {
  if (req.method === 'POST') {
    res.writeHead(303, { location: '/me', 'set-cookie': 'session=1; Secure; HttpOnly; SameSite=None; Path=/' });
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(req.url === '/me' ? `<!doctype html><title>Me</title><body><p id="me">${req.headers.cookie || 'nobody'}</p></body>`
    : `<!doctype html><html lang="en"><head><title>Home</title></head><body><h1>Home</h1><form method="post" action="/login"><button>Log in</button></form>
<script>
window.events = [];
function track(name) { events.push("old " + name); }
</script>
<script>track("page");</script></body></html>`);
});

const script = (word) => `window.events = [];\nfunction track(name) { events.push("${word} " + name); }\n`;
const look = (color) => `h1 { color: rgb(${color}) }\n`;

let session;
let say; // to the driver
try {
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  save('src/analytics.js', script('mine'));
  save('src/look.css', look('1, 2, 3'));
  const bin = fileURLToPath(new URL('../bin/patchin.js', import.meta.url));
  const preview = start(process.execPath, [bin, `127.0.0.1:${site.address().port}`, '--port', '0', '--replace', 'src/analytics.js=function track'], { cwd: dir });
  let out = '';
  for (const s of [preview.stdout, preview.stderr]) s.on('data', (d) => (out += d));
  await until(() => /Ctrl-C/.test(out), 'the preview');
  const link = out.match(/Open +(\S+)/)[1];

  const port = 20000 + Math.floor(Math.random() * 20000);
  const driver = start(browser.dir ? path.join(browser.dir, browser.driver) : browser.driver, browser.args(String(port)), { stdio: ['ignore', 'inherit', 'inherit'] });
  driver.on('error', (err) => { console.error(`${browser.driver}: ${err.message}`); process.exit(1); });
  say = async (method, at, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${at}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    const { value } = await res.json();
    if (!res.ok) throw new Error(`${at}: ${value.error}: ${value.message}`);
    return value;
  };
  await until(async () => (await say('GET', '/status')).ready, `${browser.driver} to start`);
  const made = await say('POST', '/session', { capabilities: { alwaysMatch: browser.wants } });
  session = `/session/${made.sessionId}`;
  console.log(`${made.capabilities.browserName} ${made.capabilities.browserVersion} on ${os.platform()}, at ${link}`);
  const js = (code) => say('POST', `${session}/execute/sync`, { script: `return (${code});`, args: [] });
  const step = async (what, run) => { await run(); console.log(`  ✓ ${what}`); };

  await step('the printed link opens, with the local code in place of the site\'s', async () => {
    await say('POST', `${session}/url`, { url: link });
    await until(() => js('window.events && events.join()'), 'the scripts');
    assert.equal(await js('events.join()'), 'mine page', 'the site\'s other script can use the local function');
    assert.equal(await js('getComputedStyle(document.querySelector("h1")).color'), 'rgb(1, 2, 3)');
  });
  await step('CSS swaps in without a reload', async () => {
    await js('window.stayed = true');
    await new Promise((r) => setTimeout(r, 1500)); // let the page see the state it starts from
    save('src/look.css', look('4, 5, 6'));
    await until(() => js('getComputedStyle(document.querySelector("h1")).color === "rgb(4, 5, 6)"'), 'the new colour');
    assert.equal(await js('window.stayed === true'), true);
  });
  await step('JavaScript reloads the page', async () => {
    save('src/analytics.js', script('new'));
    await until(() => js('window.events && events.join() === "new page"'), 'the new script');
    assert.equal(await js('window.stayed === undefined'), true);
  });
  const panel = 'document.querySelector("[aria-label=\'Build errors\']")';
  await step('a mistake shows on the page, on top, and goes away when it\'s fixed', async () => {
    await new Promise((r) => setTimeout(r, 1500));
    save('src/analytics.js', 'function track( {');
    await until(() => js(`!!${panel}`), 'the error');
    assert.match(await js(`${panel}.shadowRoot.textContent`), /src\/analytics\.js:1/);
    assert.equal(await js(`(function (r) { var at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.width > 100 && at === ${panel}; })(${panel}.getBoundingClientRect())`), true, 'it can be seen');
    assert.equal(await js('events.join()'), 'new page', 'the last good version still runs');
    save('src/analytics.js', script('fixed'));
    await until(() => js(`!${panel} && window.events && events.join() === "fixed page"`), 'the fix');
  });
  await step('logging in works', async () => {
    await js('document.forms[0].submit()');
    assert.equal(await until(() => js('document.querySelector("#me") && document.querySelector("#me").textContent'), 'the next page'), 'session=1');
  });
} catch (err) {
  console.error(`✗ ${err.message}`);
  process.exitCode = 1;
} finally {
  if (session) await say('DELETE', session).catch(() => {});
  for (const child of children) child.kill();
  site.closeAllConnections();
  site.close();
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
