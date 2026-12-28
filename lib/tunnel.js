// --tunnel: a public https link to the preview, through a Cloudflare quick tunnel (no account).
//
// A public copy of a real site, with someone else's code in it, is also what a fake login page is.
// So the public link is for looking only: it opens on a page that says what it is, nothing but plain
// page loads gets through to the site, and search engines are asked to leave it out. (A form that the
// page's own scripts send to some other address can't be stopped here.) The preview on your own
// computer has none of these limits.
import { spawn } from 'node:child_process';
import { BASE, escapeHtml, NAME } from './config.js';

const SEEN = `${NAME}_seen=1`;
const LOOK = `${BASE}/look`;

const doorstep = (site, at) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Preview of ${escapeHtml(site.host)}</title>
<style>
:root { color-scheme: light dark }
body { font: 1.0625rem/1.55 system-ui, sans-serif; max-width: 34rem; margin: 0 auto; padding: 12vh 1.25rem 2rem; overflow-wrap: anywhere }
h1 { font-size: 1.5rem; line-height: 1.25; text-wrap: balance }
button { font: inherit; font-weight: 600; padding: .6rem 1.1rem; margin-top: .5rem; cursor: pointer }
</style>
</head>
<body>
<main>
<h1>This is a preview, not the real ${escapeHtml(site.host)}</h1>
<p>Someone is sharing it from their own computer, with their unfinished code in it.</p>
<p><strong>Don't type passwords, card numbers or anything private here.</strong> Logging in is switched off, but some forms may still really send.</p>
<form method="post" action="${LOOK}?to=${encodeURIComponent(at)}"><button>See the preview</button></form>
<p><a href="${escapeHtml(site.origin + at)}">Go to the real site instead</a></p>
</main>
</body>
</html>
`;

// Answers a request on the public link that may not go any further. Returns false for one that may.
export function stopAtDoor(req, res, { site, host }) {
  const answer = (status, type, body, more) => {
    res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'content-security-policy': "frame-ancestors 'none'", ...more });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  };
  const [pathname, query] = req.url.split('?');
  if (pathname === LOOK && req.method === 'POST') {
    // Only from the button itself: another site must not be able to skip the page for its visitors.
    if (req.headers.origin !== `https://${host}`) return answer(403, 'text/plain', 'Open the link itself first.');
    const to = new URLSearchParams(query).get('to') || '/';
    return answer(303, 'text/plain', '', { location: /^\/(?![/\\])/.test(to) ? to : '/', 'set-cookie': `${SEEN}; Path=/; Secure; HttpOnly; SameSite=Lax` });
  }
  if (!['GET', 'HEAD'].includes(req.method)) return answer(403, 'text/plain', `This public preview is for looking only, so nothing was sent to ${site.host}.`);
  if (String(req.headers.cookie || '').split(/;\s*/).includes(SEEN)) return false;
  if (/text\/html/.test(req.headers.accept || '')) return answer(200, 'text/html', doorstep(site, req.url));
  return answer(403, 'text/plain', 'Open the link in a browser first.');
}

const bin = () => process.env.PATCHIN_CLOUDFLARED || 'cloudflared';
const INSTALL = 'brew install cloudflared   (other systems: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)';

export function startTunnel(port, { onStop, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin(), ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let up = false;
    let closing = false;
    const fail = (why) => {
      clearTimeout(timer);
      closing = true;
      child.kill();
      reject(new Error(why));
    };
    const lastLines = (n) => out.trim().split('\n').slice(-n).join('\n');
    const timer = setTimeout(() => fail(`cloudflared gave no link within ${timeoutMs / 1000} s:\n${lastLines(4)}`), timeoutMs);
    const read = (d) => {
      if (up) return;
      out += d;
      const m = out.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/); // api.… shows up in errors
      if (!m) return;
      up = true;
      clearTimeout(timer);
      resolve({ url: m[0], close: () => { closing = true; child.kill(); } });
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', (err) => fail(err.code === 'ENOENT' ? `--tunnel needs cloudflared (free, no account): ${INSTALL}` : err.message));
    child.on('exit', () => {
      if (closing) return;
      if (up) return onStop();
      fail(`cloudflared stopped before the link was up:\n${lastLines(3)}\n(A ~/.cloudflared/config.yaml stops quick tunnels: move it aside while you use ${NAME} --tunnel.)`);
    });
  });
}
