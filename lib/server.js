// The preview: the real site, passed through, with the local code put into its pages.
//
//   /                  the site's own page at that path, with the local code in it
//   /__patchin/<file>   the local bundles
//   /__patchin/state    what the code is now, and build errors, read by /__patchin/reload.js on the page
//
// Everything else (images, forms, logins, video) goes to the site and back unchanged.
//
// Each site gets its own address, http://<site>.localhost:<port>. Browsers share cookies between
// everything on plain "localhost", so passing cookies along there would send one site's login, or
// another local project's, to this site. On plain localhost the preview works without them.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import { BASE, escapeHtml, isCss, NAME, quoted } from './config.js';
import { addressOf, countLines, linesOf, matcher, rewritePage, titleOf } from './page.js';
import { stopAtDoor } from './tunnel.js';

const CLIENT = new URL('./client.js', import.meta.url);
const TYPES = {
  js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf'
};
const LOCAL = ['localhost', '127.0.0.1', '[::1]'];

// Headers that belong to one connection, or that would tell the site about the tunnel. (Cloudflare
// refuses requests that arrive carrying another Cloudflare zone's cf-* headers.)
const NOT_SENT = /^(connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|host|accept-encoding|if-none-match|if-modified-since|cf-.*|cdn-loop|x-forwarded-.*|x-real-ip|forwarded)$/;
// …and that would break the preview or outlive it in the browser.
const NOT_RETURNED = /^(connection|keep-alive|proxy-.*|trailer|transfer-encoding|upgrade|content-security-policy.*|strict-transport-security|alt-svc|nel|report-to|reporting-endpoints)$/;

export const localName = (origin) => `${new URL(origin).host.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 63).replace(/-$/, '')}.localhost`;

// The preview is http and on another host, so a cookie tied to the site's domain or to https
// would be refused. Names starting with __Secure-/__Host- must keep Secure to be accepted at all.
export function localCookie(cookie) {
  const keepSecure = /^__(secure|host)-/i.test(cookie);
  return cookie.split(';').filter((part, i) => i === 0 || !/^\s*domain\s*=/i.test(part))
    .filter((part, i) => i === 0 || keepSecure || !/^\s*(secure|partitioned)\s*$/i.test(part))
    .map((part, i) => (i > 0 && !keepSecure && /^\s*samesite\s*=\s*none\s*$/i.test(part) ? ' SameSite=Lax' : part))
    .join(';');
}

function decode(body, encoding) {
  if (!encoding || encoding === 'identity') return body;
  if (encoding === 'br') return zlib.brotliDecompressSync(body);
  if (encoding === 'gzip' || encoding === 'deflate') return zlib.unzipSync(body);
  return null;
}

// `code` is a promise of watchCode's result.
export async function startServer({ origin, port, code: building, log }) {
  const site = new URL(origin);
  const own = localName(origin);
  const client = fs.readFileSync(CLIENT);
  const lib = site.protocol === 'https:' ? https : http;
  const agent = new lib.Agent({ keepAlive: true });
  const said = new Set();
  const once = (key, line) => { if (!said.has(key)) { said.add(key); log(line); } };
  const states = new Map(); // how each swap stood, by file and page, and by file on the last page seen
  let publicHost = null;
  let code;

  function send(res, status, type, body, head) {
    res.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin' });
    res.end(head ? undefined : body);
  }
  const message = (res, status, title, text) => send(res, status, 'text/html; charset=utf-8',
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title><script src="${BASE}/reload.js"></script><body style="font:1rem/1.5 system-ui;max-width:40em;margin:3em auto;padding:0 1em"><h1 style="font-size:1.3em">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`);

  function localFile(res, name, head) {
    if (name === 'reload.js') return send(res, 200, TYPES.js, client, head);
    const body = code.file(name);
    if (!body) return send(res, 404, 'text/plain; charset=utf-8', `No ${name} here.`, head);
    send(res, 200, TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream', body, head);
  }

  // What a swap did here, said once, and again when that changes. After you publish, the preview looks
  // the same whether that went right or not, so what's on the site is compared with the file.
  function report({ entry, gone, old, copies, newText, elsewhere }, pathname) {
    const { src, replaces } = entry;
    const name = (p) => addressOf(p) ?? `pasted code, ${countLines(p.inside)}: ${titleOf(p.inside)}`;
    const state = copies && old.length ? 'both' : copies > 1 ? 'twice' : copies ? 'live' : gone.length > 1 ? 'several' : gone.length ? 'swapped' : 'missing';
    const here = states.get(`${src} ${pathname}`);
    const last = states.get(src);
    const now = state === 'live' ? `live ${code.source(entry)}` : state; // live again after an edit is news
    if (now === here) return;
    states.set(`${src} ${pathname}`, now);
    if (state !== 'missing') states.set(src, now);

    if (state === 'both') {
      log(`! ${src}: your code is on ${pathname}, but the old code is still there too, so both run on the live site. Take this out:\n    ${name(old[0])}`);
    } else if (state === 'twice') {
      log(`! ${src}: ${pathname} has the same code as your file ${copies} times, so it runs ${copies} times on the live site, and once in the preview. Unless that's on purpose, leave one.`);
    } else if (state === 'several') {
      if (here || !last) log(`! ${src}: "${replaces}" matches ${gone.length} different things on ${pathname}, and took the place of them all:\n${gone.map((p) => `    ${name(p)}\n`).join('')}  If one isn't yours, use a longer piece of the one that is.`);
    } else if (state === 'missing') {
      // Not on this page, but it has its place on another: nothing's wrong.
      if (here || !last) once(`missing ${src} ${here ? pathname : ''}`, `! ${src}: no script or style on ${pathname} has "${replaces}" in it, so it isn't loaded there.${elsewhere ? ' (The page has that text, but outside the tags. Use a piece of the code itself.)' : ''}\n  To see what's there: ${NAME} pull ${quoted(origin + pathname)}`);
    } else if (!last && gone.length) {
      const pasted = addressOf(gone[0]) === null;
      const less = pasted && linesOf(code.source(entry)).length * 2 < linesOf(gone[0].inside).length;
      const compared = !pasted ? '' : state === 'live' ? '. The site has the same code as your file' : '. Your file is different from it';
      log(`✓ ${src} is in place of ${name(gone[0])} (checked on ${pathname})${compared}${less ? `.\n  Yours has ${countLines(code.source(entry))}. The swap takes out the whole script, so whatever you left out no longer runs here.` : ''}`);
    } else if (state === 'live' && last !== now) {
      log(`✓ ${src} is live: what the site has on ${pathname} is the same as your file.${gone.length ? '' : `\n  But "${replaces}" isn't in it any more, so your next changes won't show here.${newText ? ` Use this as its "replaces" from now on:\n    ${newText}` : ''}`}`);
    }
  }

  function page(html, pathname, visited) {
    const r = rewritePage(html, { entries: code.entries(), page: pathname, host: site.host, cssOf: code.cssOf, source: code.source });
    if (!visited) return r.html; // an error page answering for a missing image, say
    r.swaps.forEach((swap) => report(swap, pathname));
    for (const { entry, copies } of r.doubled) {
      const swaps = copies.map((c) => `--replace ${quoted(`${entry.src}=${c.text ?? c.address ?? '…'}`)}`);
      const [{ address }] = copies;
      const what = address === null ? `The code in ${entry.src} is also pasted into ${pathname}, so both run`
        : `The site already loads its own ${address.split(/[?#]/)[0].split('/').pop()}, so on ${pathname} both run`;
      once(`doubled ${entry.src}`, copies.length === 1
        ? `! ${what}. To swap it for yours: ${swaps[0]}`
        : `! The site already has ${copies.length} scripts or styles like ${entry.src}, and on ${pathname} they run next to yours. To swap one for yours, pick it:\n${swaps.map((o) => `    ${o}`).join('\n')}`);
    }
    return r.html;
  }

  function passThrough(req, res, { pathname, hostname }) {
    const isPublic = hostname === publicHost;
    const logins = hostname === own;
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !NOT_SENT.test(k)));
    headers.host = site.host;
    // Only what both this browser and decode() can read. Browsers leave br out on plain http.
    const readable = String(req.headers['accept-encoding'] || '').split(',').map((e) => e.trim().toLowerCase())
      .filter((e) => /^(gzip|br|deflate)$/.test(e.split(';')[0]) && !/;\s*q=0(\.0*)?$/.test(e));
    headers['accept-encoding'] = readable.join(', ') || 'identity';
    if (!logins) delete headers.cookie;
    if (isPublic) delete headers.authorization;
    // Sites check that forms come from their own pages. Ours do; anyone else's stay as they are.
    for (const name of ['origin', 'referer']) {
      try {
        const from = new URL(headers[name]);
        if (from.host === req.headers.host) headers[name] = headers[name].replace(from.origin, site.origin);
      } catch { /* none, or "null" */ }
    }

    const failed = (err) => {
      if (res.headersSent) return res.destroy();
      message(res, 502, `Couldn't load ${site.host}`, `${err.code || err.message}. Check the site is up and you're online, then reload.`);
    };
    // Connections to the site are kept open and used again. The site may hang up on one just as it's
    // used, which isn't a real failure: a request that only asks for something is sent again, on a new
    // connection. One that sends something can't be, so it gets a new connection to begin with.
    const asks = ['GET', 'HEAD'].includes(req.method) && !req.headers['content-length'] && !req.headers['transfer-encoding'];
    let up;
    const waiting = setTimeout(() => up.destroy(new Error('No answer within 30 seconds')), 30000);
    res.on('close', () => { clearTimeout(waiting); if (!res.writableFinished) up.destroy(); });
    const ask = (over) => {
      let answered = false;
      up = lib.request({ agent: over, hostname: site.hostname, port: site.port || undefined, method: req.method, path: req.url, headers });
      up.on('error', (err) => {
        if (up.reusedSocket && !answered && ['ECONNRESET', 'EPIPE'].includes(err.code) && !res.destroyed) return ask(false);
        clearTimeout(waiting);
        failed(err);
      });
      up.on('response', (answer) => { answered = true; clearTimeout(waiting); passBack(answer); });
      if (asks) up.end();
      else req.pipe(up);
    };
    const passBack = async (answer) => {
      const out = Object.fromEntries(Object.entries(answer.headers).filter(([k]) => !NOT_RETURNED.test(k)));
      // Another site may be previewed on this port next: nothing may stay in the browser's cache.
      out['cache-control'] = 'no-store';
      if (out['set-cookie']) {
        if (logins) out['set-cookie'] = out['set-cookie'].map(localCookie);
        else delete out['set-cookie'];
      }
      if (isPublic) {
        delete out['www-authenticate']; // no asking for a password on this address
        out['x-robots-tag'] = 'noindex, nofollow';
        out['content-security-policy'] = "form-action 'self'";
      }
      if (out.location) {
        try {
          const to = new URL(out.location, new URL(req.url, site.origin));
          if (to.host === site.host) out.location = to.pathname + to.search + to.hash;
        } catch { /* not an address: leave it */ }
      }
      const isPage = /text\/html/i.test(out['content-type'] || '') && !['204', '304'].includes(String(answer.statusCode)) && !answer.headers['content-range'];
      if (!isPage) {
        res.writeHead(answer.statusCode, out);
        answer.on('error', () => res.destroy());
        return answer.pipe(res);
      }
      try {
        const chunks = [];
        for await (const c of answer) chunks.push(c);
        const raw = Buffer.concat(chunks);
        const body = raw.length ? decode(raw, answer.headers['content-encoding']) : raw;
        if (!body) { // an encoding we didn't ask for
          res.writeHead(answer.statusCode, out);
          return res.end(raw);
        }
        delete out['content-encoding'];
        delete out['content-length'];
        await code.refresh();
        if (req.method === 'HEAD') {
          res.writeHead(answer.statusCode, out);
          return res.end();
        }
        const visited = answer.statusCode < 400 && [undefined, 'document'].includes(req.headers['sec-fetch-dest']);
        const html = Buffer.from(page(body.toString('latin1'), pathname, visited), 'latin1');
        res.writeHead(answer.statusCode, { ...out, 'content-length': html.length });
        res.end(html);
      } catch (err) {
        failed(err);
      }
    };
    ask(asks && agent);
  }

  async function handle(req, res) {
    // Only addresses we gave out. Otherwise any web page could point a domain of its own at this
    // computer and read the preview through it.
    const hostname = (req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (![...LOCAL, own, publicHost].includes(hostname)) return send(res, 403, 'text/plain; charset=utf-8', `${NAME}: open http://${own}:${bound}/`);
    if (!req.url.startsWith('/')) return send(res, 400, 'text/plain; charset=utf-8', 'Bad request');
    if (hostname === publicHost && stopAtDoor(req, res, { site, host: publicHost })) return;
    code ??= await building;
    const pathname = req.url.split('?')[0];
    const head = req.method === 'HEAD';

    if (pathname === `${BASE}/state`) {
      await code.refresh();
      return send(res, 200, 'application/json', JSON.stringify(code.state()), head);
    }
    if (pathname.startsWith(`${BASE}/`)) return localFile(res, pathname.slice(BASE.length + 1), head);
    // A service worker would keep answering for this address after the preview is gone.
    if (req.headers['service-worker'] === 'script') return send(res, 404, 'text/plain; charset=utf-8', 'Service workers are off in the preview.', head);

    // A replaced file that the site's own scripts load by address rather than by tag.
    if (/\.(m?js|css)$/i.test(pathname)) {
      const mine = code.entries().find((e) => e.replaces && isCss(e.src) === isCss(pathname) && matcher(e.replaces).test(pathname));
      if (mine) {
        once(`swapped ${mine.src}`, `✓ ${mine.src} is in place of ${pathname}`);
        return localFile(res, mine.file, head);
      }
    }
    passThrough(req, res, { pathname, hostname });
  }

  const onRequest = (req, res) => handle(req, res).catch((err) => {
    if (res.headersSent) res.destroy();
    else message(res, 500, 'The preview hit a problem', err.message);
  });

  // Both loopback addresses, because browsers try either for "localhost"; nothing else on the
  // network can connect.
  const servers = [];
  const listen = (address, p) => new Promise((resolve, reject) => {
    const server = http.createServer(onRequest);
    server.once('error', reject);
    server.keepAliveTimeout = 120000; // cloudflared uses a connection again for up to 90 seconds
    server.listen(p, address, () => { servers.push(server); resolve(server.address().port); });
  });
  const close = () => { agent.destroy(); for (const s of servers) { s.close(); s.closeAllConnections(); } };
  let bound;
  try {
    bound = await listen('127.0.0.1', port);
    await listen('::1', bound).catch((err) => { if (err.code === 'EADDRINUSE') throw err; }); // no IPv6 is fine
  } catch (err) {
    close();
    throw err.code === 'EADDRINUSE' ? new Error(`Port ${port} is in use, maybe by another preview. Stop that, or add --port ${port + 1}`) : err;
  }

  return {
    port: bound,
    host: own,
    allow: (host) => (publicHost = host),
    // Says how the code fits a page (a latin1 string) before anyone opens it.
    check: async (html, pathname) => { code ??= await building; page(html, pathname, true); },
    close
  };
}
