#!/usr/bin/env node
import dns from 'node:dns/promises';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_FILE, isCode, loadConfig, makeEntries, NAME, quoted, readConfig, saveConfig } from '../lib/config.js';
import { buildCode, findCode, watchCode } from '../lib/code.js';
import { describeList, listCode, saveCode } from '../lib/pull.js';
import { startServer } from '../lib/server.js';
import { startTunnel } from '../lib/tunnel.js';

const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const HELP = `${NAME} ${version}: a dev server for sites that don't have one

  ${NAME} <url> [files...]     open the site with your code in it; reloads when you save
  ${NAME}                      the same, using ${CONFIG_FILE}
  ${NAME} pull [url]           list the scripts and styles on a page of the site
  ${NAME} pull [url] 1 3       save those as files in src/, set up to take the place of the originals
  ${NAME} build [files...]     write the same bundles to dist/, minified, to ship your way

Without files, it uses what it finds: everything in src/ on every page, src/pages/about.js on
/about (home.js on /). JavaScript, TypeScript and CSS, with imports bundled in.

  --replace <file>=<text>    swap out the site's own copy instead of adding yours next to it. The text
                             is from its tag, or from inside code pasted into the page:
                             --replace src/site.js=site.min.js
                             (pull works this out for you)
  --tunnel                   also a public https link, for phones and sharing: to look, without logins
                             or most forms (needs cloudflared)
  --port <number>            default 4173
  --save                     remember this in ${CONFIG_FILE}
  -v, --version   -h, --help

Your code never touches the live site. Forms and logins in the preview do: they're real.
`;

class Stop extends Error {}
const stop = (text) => { throw new Stop(text); };

function parse(argv) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        replace: { type: 'string', multiple: true, default: [] },
        tunnel: { type: 'boolean' },
        port: { type: 'string', default: '4173' },
        save: { type: 'boolean' },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' }
      }
    });
  } catch (err) {
    return stop(`${err.message.split('. ')[0]}. See ${NAME} --help`);
  }
}

// "example.com/about" -> a URL; a file name -> null.
function asUrl(text) {
  if (!text) return null;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(text);
  if (!/^https?:\/\//i.test(text)) {
    if (fs.existsSync(text) || isCode(text)) return null;
    if (!local && !/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/|$)/i.test(text)) return null;
    text = `${local ? 'http' : 'https'}://${text}`;
  }
  return URL.canParse(text) ? new URL(text) : stop(`"${text}" isn't an address.`);
}

function replacements(list) {
  return new Map(list.map((r) => {
    const i = r.indexOf('=');
    if (i < 1 || i === r.length - 1) stop(`--replace needs <file>=<text>, like --replace src/site.js=site.min.js (got "${r}")`);
    return [path.normalize(r.slice(0, i)).split(path.sep).join('/'), r.slice(i + 1)];
  }));
}

// What to load: the files named, else the config's list, else whatever is found.
function chooseCode({ cwd, files, replace, config }) {
  const swaps = replacements(replace);
  const withSwaps = (entries) => {
    const known = new Set(entries.map((e) => e.src));
    for (const e of entries) if (swaps.has(e.src)) e.replaces = swaps.get(e.src);
    const extra = Object.fromEntries([...swaps].filter(([src]) => !known.has(src)).map(([src, replaces]) => [src.replace(/^src\//, ''), { src, replaces }]));
    return [...entries, ...makeEntries(extra, cwd)];
  };
  if (files.length) {
    const map = Object.fromEntries(files.map((f) => [path.normalize(f).split(path.sep).join('/').replace(/^(\.\.\/)+|^\/|^src\//g, ''), { src: f }]));
    return { entries: withSwaps(makeEntries(map, cwd)) };
  }
  if (config?.entries) return { entries: withSwaps(config.entries) };
  const find = () => withSwaps(findCode(cwd));
  return { entries: find(), find };
}

const NOTHING = `No code here to load. Make a src/ folder with a site.js or site.css in it, or name a file:
  ${NAME} <url> path/to/file.js`;

async function getPage(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'Mozilla/5.0' } });
    return { res, body: Buffer.from(await res.arrayBuffer()) };
  } catch (err) {
    return stop(`Couldn't reach ${url.origin} (${err.cause?.code || err.message}). Check the address and that you're online.`);
  }
}

// The site's real address. Many send example.com to www.example.com; following that here keeps the
// first click from leaving the preview. A redirect to some other site is left to the browser.
async function resolveSite(url) {
  const { res, body } = await getPage(url);
  const bare = (u) => u.hostname.replace(/^www\./, '');
  const final = new URL(res.url);
  const same = bare(final) === bare(url);
  const isPage = res.ok && same && /html/i.test(res.headers.get('content-type') || '');
  return { origin: same ? final.origin : url.origin, status: res.status, page: isPage ? { html: body.toString('latin1'), pathname: final.pathname } : null };
}

function describe(entry) {
  if (entry.replaces) return `to replace "${entry.replaces}"${entry.page ? ` on ${entry.page}` : ''}`;
  if (entry.placement === 'none') return 'loaded by another file';
  return `${entry.page ? entry.page : 'every page'}, ${entry.placement === 'head' ? 'in <head>' : 'before </body>'}`;
}

async function preview(cwd, positionals, values) {
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) stop(`--port needs a number up to 65535 (got "${values.port}")`);
  const config = loadConfig(cwd);
  const url = asUrl(positionals[0]) || asUrl(config?.site);
  const files = asUrl(positionals[0]) ? positionals.slice(1) : positionals;
  if (values.save && config) stop(`${CONFIG_FILE} is already here: edit it, or remove it and use --save again.`);
  const chosen = chooseCode({ cwd, files, replace: values.replace, config });
  if (!url) {
    if (files.length || config) stop(`Which site? ${NAME} <url>${files.length ? ` ${files.join(' ')}` : ''}`);
    process.stdout.write(HELP);
    process.exit(1);
  }
  if (!chosen.entries.length) stop(NOTHING);

  const { origin, status, page } = await resolveSite(url);
  const log = (text) => console.log(text);
  const closers = [];
  const shutDown = async (exitCode) => {
    await Promise.allSettled(closers.reverse().map((close) => close()));
    process.exit(exitCode);
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => shutDown(0));

  try {
    // The port first: nothing is built if it's taken. Pages asked for meanwhile wait for the code.
    let built;
    const server = await startServer({ origin, port, code: new Promise((r) => (built = r)), log });
    closers.push(() => server.close());
    const code = await watchCode({ ...chosen, cwd, log });
    closers.push(() => code.close());
    built(code);

    const entries = code.entries();
    const wide = Math.max(...entries.map((e) => e.src.length));
    const failed = code.failed();
    log(`\n${NAME} ${version}   ${origin}${status >= 400 ? `   (it answered ${status})` : ''}\n`);
    for (const e of entries) log(`  ${failed.includes(e.src) ? '✗' : '·'} ${e.src.padEnd(wide)}   ${describe(e)}`);
    if (values.save) {
      const listed = files.length > 0 || values.replace.length > 0;
      saveConfig(cwd, { site: origin, entries: listed ? entries : null });
      log(`\nSaved in ${CONFIG_FILE}. From now on: ${NAME}${listed ? '\nIt lists these files, so add new ones there too.' : ''}`);
    }

    if (page) {
      log('');
      await server.check(page.html, page.pathname);
    }

    const at = `${url.pathname}${url.search}`;
    log(`\nOpen     http://${server.host}:${server.port}${at}`);
    // Safari asks the system, and older systems don't know *.localhost names.
    if (!await dns.lookup(server.host).catch(() => null)) log(`Safari   http://localhost:${server.port}${at}   (without logins)`);
    if (values.tunnel) {
      const tunnel = await startTunnel(server.port, {
        onLink: (host) => server.allow(host),
        onStop: () => log(`! The public link has stopped working (cloudflared quit). Restart ${NAME} for a new one.`),
      });
      closers.push(() => tunnel.close());
      log(`Public   ${tunnel.url}${at}${tunnel.works ? '' : '\n         It may take a minute to start working.'}\n         Anyone with the link can look, while this runs. Logins don't work on it, nor most forms.`);
    }
    log('\nIt reloads when you save. Forms and logins are real: they reach the site. Ctrl-C stops it.\n');
  } catch (err) {
    console.error(`✗ ${err.message}`);
    await shutDown(1);
  }
}

// `pull <url>` lists what's on that page; with numbers from the list, it saves those.
async function pull(cwd, args) {
  const site = asUrl(readConfig(cwd)?.site);
  const [first] = args;
  // An address, or a page of the site this folder is set up for: "/pricing".
  const given = first?.startsWith('/') && site ? new URL(first, site) : asUrl(first);
  const url = given || site;
  const numbers = given ? args.slice(1) : args;
  if (!url) stop(`Which page? ${NAME} pull <url>`);
  const wrong = numbers.find((n) => !/^\d+$/.test(n));
  if (wrong !== undefined) stop(`pull takes an address and numbers from its list (got "${wrong}").`);

  const { res, body } = await getPage(url);
  if (!res.ok) stop(`${url.href} answered ${res.status}, so there's nothing to pull.`);
  const pageUrl = new URL(res.url);
  if (pageUrl.hostname.replace(/^www\./, '') !== url.hostname.replace(/^www\./, '')) stop(`${url.href} sends you on to ${pageUrl.origin}. To pull from there, use that address.`);

  const html = body.toString('latin1');
  const charset = `${res.headers.get('content-type')} ${html.slice(0, 2048).match(/<meta[^>]*charset[^>]*>/i)?.[0] || ''}`.match(/charset\s*=\s*["']?([\w-]+)/i)?.[1] || 'utf-8';
  const list = listCode(html);
  if (!list.length) stop(`No scripts or styles on ${url.href}.`);
  const command = `${NAME} pull ${quoted(first && given ? first : url.href)}`;
  if (!numbers.length) {
    console.log(`\n${url.href}\n\n${describeList(list)}\nSave the ones you need:  ${command} <numbers>\n`);
    return;
  }
  const picks = [...new Set(numbers.map(Number))];
  const missing = picks.find((n) => n < 1 || n > list.length);
  if (missing !== undefined) stop(`There's no ${missing}: the list goes from 1 to ${list.length}. See it with ${command}`);

  const { saved, found } = await saveCode({ cwd, html, list, picks, pageUrl, decode: (s) => new TextDecoder(charset).decode(Buffer.from(s, 'latin1')) });
  const wide = Math.max(...saved.map((s) => s.src.length));
  console.log('');
  for (const s of saved) {
    console.log(`✓ ${s.src.padEnd(wide)}   ${s.address ?? `pasted ${s.type}, ${s.lines}`}`);
    if (s.minified) console.log("  This one is minified: it's what the site loads, not the code it was made from.");
  }
  const pasted = saved.filter((s) => s.address === null);
  const at = `${url.pathname}${url.search}`;
  console.log(`\nIn the preview they take the place of the site's own. That's set in ${CONFIG_FILE}, and only the\nfiles listed there are loaded, so add any new ones to it.${found.length ? `\nAlso on that list, since they were here already: ${found.map((e) => e.src).join(', ')}` : ''}\n`);
  console.log('1. Keep a copy of the original, or commit it: once you publish, the site doesn\'t have it any more.');
  console.log(`2. Start it, and edit the file${saved.length > 1 ? 's' : ''}:   ${NAME}${at === '/' ? '' : ` ${quoted(url.href)}`}`);
  console.log(`3. When it's right, put ${saved.length > 1 ? 'each one' : 'it'} back where the site has it.${pasted.length ? ` For pasted code: the file as it is, between\n   the same ${[...new Set(pasted.map((s) => `<${s.type}>`))].join(' or ')} tags. Leave everything else in that box alone.\n   Then reload the preview: it says when the site has the same code as your file.` : ''}\n`);
}

async function build(cwd, files) {
  const { entries, find } = chooseCode({ cwd, files, replace: [], config: loadConfig(cwd) });
  if (!entries.length) stop(NOTHING);
  const written = await buildCode({ entries, found: !!find, cwd });
  for (const { file, bytes } of written) console.log(`${file}   ${bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`}`);
}

async function main() {
  const { values, positionals } = parse(process.argv.slice(2));
  if (values.help) return process.stdout.write(HELP);
  if (values.version) return console.log(version);
  const cwd = process.cwd();
  const [first] = positionals;
  if (first === 'build') return build(cwd, positionals.slice(1));
  if (first === 'pull') return pull(cwd, positionals.slice(1));
  return preview(cwd, positionals, values);
}

main().catch((err) => {
  // esbuild's own errors already read well; its summary line on top doesn't add anything.
  console.error(err.errors?.length ? err.errors.map((e) => `✗ ${e.location ? `${e.location.file}:${e.location.line}:${e.location.column + 1}: ` : ''}${e.text}`).join('\n') : `✗ ${err.message}`);
  process.exit(1);
});
