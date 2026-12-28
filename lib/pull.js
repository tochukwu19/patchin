// `pull`: lists the code on a page of the site, and saves the pieces you pick as local files that
// take their place in the preview.
import fs from 'node:fs';
import path from 'node:path';
import { addEntries, readConfig, servedAs } from './config.js';
import { findCode, withoutImported } from './code.js';
import { addressOf, attr, countLines, isCode, pieces, stemOf, textFor, titleOf } from './page.js';

// What's on the page, in the order it's listed: pasted code first, then files. `html` is one
// character per byte, like everywhere the page is searched.
export function listCode(html) {
  const lineAt = (index) => html.slice(0, index).split('\n').length;
  const headEnd = html.search(/<\/head\s*>/i);
  const all = pieces(html).filter((p) => isCode(p) && (addressOf(p) !== null
    ? p.kind !== 'link' || /stylesheet/i.test(attr(p.tag, 'rel') || '')
    : p.kind !== 'link' && p.inside.trim())).map((p) => {
    const address = addressOf(p)?.replace(/&amp;/g, '&') ?? null;
    // Site builders have no names for pasted code, so people put a comment above it.
    // One that ends something is about the code before it.
    const comment = html.slice(Math.max(0, p.index - 200), p.index).match(/<!--(?!\s*(?:end\b|\/))\s*([^<>[\]]{2,60}?)\s*-->\s*$/i)?.[1];
    return {
      piece: p,
      address,
      type: p.kind === 'script' ? 'script' : 'style',
      where: p.index < headEnd ? 'head' : 'body',
      name: address === null ? comment || attr(p.tag, 'id') : null,
      lines: countLines(p.inside),
      // As the browser's console counts them: "(index):12".
      from: lineAt(p.index),
      to: lineAt(p.index + p.tag.length + p.inside.length),
      title: titleOf(p.inside)
    };
  });
  // The same code twice is one thing: a swap takes the place of both.
  const same = (a, b) => a.type === b.type && (a.address ?? a.piece.inside) === (b.address ?? b.piece.inside);
  const once = all.filter((c, i) => i === all.findIndex((other) => same(other, c)));
  return [...once.filter((c) => c.address === null), ...once.filter((c) => c.address !== null)];
}

export function describeList(list) {
  const wide = Math.max(...list.map((c) => `lines ${c.from}-${c.to}`.length));
  const row = (c) => {
    const n = String(list.indexOf(c) + 1).padStart(3);
    if (c.address !== null) return `${n}  ${c.type.padEnd(6)}  ${c.address.length > 100 ? `${c.address.slice(0, 48)}…${c.address.slice(-48)}` : c.address}`;
    return `${n}  ${c.type.padEnd(6)}  ${(c.from === c.to ? `line ${c.from}` : `lines ${c.from}-${c.to}`).padEnd(wide)}  in <${c.where}>  ${c.name ? `${c.name}: ` : ''}${c.title}`;
  };
  const part = (title, rows) => (rows.length ? `${title}\n${rows.map(row).join('\n')}\n` : '');
  return [part('Pasted into the page', list.filter((c) => c.address === null)), part('Loaded from a file', list.filter((c) => c.address !== null))].filter(Boolean).join('\n');
}

// In a file of its own, "../img/x.png" would point somewhere else. The site's own files become
// "/img/x.png", which the preview leaves to the site.
function fullAddress(address, base, siteOrigin, always) {
  if (/^([a-z][\w+.-]*:|\/\/|#)/i.test(address) || !URL.canParse(address, base)) return address;
  const to = new URL(address, base);
  return !always && to.origin === siteOrigin ? to.pathname + to.search + to.hash : to.href;
}
const inCss = (css, base, origin) => css
  .replace(/(@import\s+(?:url\(\s*)?["']?)([^"')\s;]+)/gi, (_, before, address) => before + fullAddress(address, base, origin, true))
  .replace(/(@import[^;]*;?)|(\burl\(\s*["']?)([^"')\s]+)/gi, (_, rule, before, address) => rule || before + fullAddress(address, base, origin));
// Only paths: a bare name like "gsap" isn't one.
const inModule = (js, base, origin) => js
  .replace(/(\b(?:from|import)\s*\(?\s*["'])(\.{0,2}\/[^"'\s]*)(?=["'])/g, (_, before, address) => before + fullAddress(address, base, origin));

const slug = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');

// Saves these pieces of the list to src/ and adds them to the config. Returns what was saved, and what else is
// in the config now because it was being loaded already.
export async function saveCode({ cwd, html, list, picks, pageUrl, decode }) {
  const config = readConfig(cwd);
  const host = (address) => new URL(address).host.replace(/^www\./, '');
  if (config?.site && host(/^https?:/i.test(config.site) ? config.site : `https://${config.site}`) !== host(pageUrl)) {
    throw new Error(`This folder is set up for ${config.site}. Use another folder for ${pageUrl.origin}.`);
  }
  // The config lists every file it loads, so what was found by looking has to go in it too.
  const found = config?.entries ? [] : await withoutImported(findCode(cwd), cwd);
  const listed = config?.entries ? Object.entries(config.entries).map(([name, e]) => ({ src: e.src, file: servedAs(name, e.src) })) : found;
  const taken = new Set();
  const saved = [];
  for (const n of picks) {
    const c = list[n - 1];
    const ext = c.type === 'script' ? 'js' : 'css';
    const stem = slug(c.address === null ? c.name || `pasted-${c.type}-${n}` : stemOf(c.address)) || `${c.type}-${n}`;
    let name = `${stem}.${ext}`;
    // The name may be taken by another file here, like src/site.ts or one in another folder.
    const used = () => taken.has(name) || listed.some((e) => e.file === name && e.src !== `src/${name}`);
    for (let i = 2; used(); i++) name = `${stem}-${i}.${ext}`;
    taken.add(name);
    if (fs.existsSync(path.join(cwd, 'src', name))) throw new Error(`src/${name} is already here, and may have your changes in it. Move or rename it to pull a fresh copy.`);

    const replaces = textFor(html, c.piece);
    if (!replaces) throw new Error(`Nothing saved: number ${n} can't be swapped by itself, because everything in it is also in another script or style on the page.`);
    let text = decode(c.piece.inside);
    let base = pageUrl;
    if (c.address !== null) {
      base = new URL(c.address, pageUrl);
      const res = await fetch(base, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': 'Mozilla/5.0' } }).catch((err) => ({ status: err.cause?.code || err.message }));
      if (!res.ok) throw new Error(`Couldn't download ${base.href} (${res.status}).`);
      text = await res.text();
    }
    const isModule = /module/i.test(attr(c.piece.tag, 'type') || '');
    if (ext === 'css') text = inCss(text, base, pageUrl.origin);
    if (isModule) text = inModule(text, base, pageUrl.origin);
    text = `${text.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd()}\n`;
    // A module runs as one: its imports are the browser's to fetch.
    const esbuild = isModule && { format: 'esm', ...(/type\s*=\s*["']?importmap/i.test(html) && { packages: 'external' }) };
    saved.push({
      ...c, name, text, src: `src/${name}`, entry: { src: `src/${name}`, replaces, ...(esbuild && { esbuild }) },
      minified: text.length > 1000 && text.length / text.split('\n').length > 300
    });
  }
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  for (const s of saved) fs.writeFileSync(path.join(cwd, s.src), s.text, { flag: 'wx' });
  addEntries(cwd, { site: pageUrl.origin, found, added: Object.fromEntries(saved.map((s) => [s.name, s.entry])) });
  return { saved, found };
}
