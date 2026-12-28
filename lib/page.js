// The site's page as the preview serves it: the same HTML with the local code put in.
//
// Pages are handled as latin1 strings, one character per byte, and only ASCII is searched for or
// added. So a page in any ASCII-based encoding comes out exactly as it went in.
import { BASE, isCss, onPage } from './config.js';

const bytes = (s) => Buffer.from(s, 'utf8').toString('latin1');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const escapeAttr = (v) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

// An opening tag, with ">" allowed inside quoted attributes.
const open = (name) => `<${name}\\b(?:"[^"]*"|'[^']*'|[^'">])*>`;
const META = new RegExp(open('meta'), 'gi');
// The page's scripts, style blocks and links. Comments are matched as well, and passed over: an old
// copy that's commented out isn't running, and must not be taken for the one that is.
const PIECE = new RegExp(`<!--[\\s\\S]*?-->|(${open('script')})([\\s\\S]*?)</script\\s*>|(${open('style')})([\\s\\S]*?)</style\\s*>|(${open('link')})`, 'gi');
const toPiece = (m) => {
  if (m[1]) return { kind: 'script', tag: m[1], inside: m[2] };
  if (m[3]) return { kind: 'style', tag: m[3], inside: m[4] };
  return m[5] ? { kind: 'link', tag: m[5], inside: '' } : null;
};
export const pieces = (html) => [...html.matchAll(PIECE)].flatMap((m) => {
  const p = toPiece(m);
  return p ? [{ ...p, index: m.index }] : [];
});
const replacePieces = (html, kind, fn) => html.replace(PIECE, (...m) => {
  const p = toPiece(m);
  return p?.kind === kind ? fn(p, m[0]) : m[0];
});
export const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'));
  return m ? m[1] ?? m[2] ?? m[3] : null;
};
const dropAttrs = (tag, ...names) => names.reduce((t, n) => t.replace(new RegExp(`\\s${n}(?:\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'>]+))?(?=[\\s/>])`, 'i'), ''), tag);
const addAttr = (tag, text) => tag.replace(/\s*\/?>$/, ` ${text}>`);

// "site.min.js" or "site.*.js": "*" stays within one word of the tag.
export const matcher = (text) => new RegExp(bytes(text).split('*').map(escapeRe).join('[^\\s"\'<>]*'));

const url = (file) => `${BASE}/${file}`;

function tagFor(entry, all) {
  let attrs = '';
  for (const [key, value] of Object.entries(entry.attributes)) {
    let known = true;
    const filled = String(value).replace(/\{url:([\w.-]+)\}/g, (_, name) => {
      const other = all.find((e) => e.name === name);
      if (!other) known = false;
      return other ? url(other.file) : '';
    });
    if (known) attrs += ` ${key}="${escapeAttr(filled)}"`;
  }
  return bytes(isCss(entry.src)
    ? `<link rel="stylesheet" href="${url(entry.file)}"${attrs}>`
    : `<script src="${url(entry.file)}"${attrs}${entry.defer ? ' defer' : ''}></script>`);
}

const linkTo = (file) => `<link rel="stylesheet" href="${url(file)}">`;

export const addressOf = (p) => attr(p.tag, p.kind === 'link' ? 'href' : 'src');
export const text = (s) => Buffer.from(s, 'latin1').toString('utf8');
export const linesOf = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);
export const countLines = (s) => { const n = linesOf(s).length; return `${n} line${n === 1 ? '' : 's'}`; };
// Scripts the browser runs, not data in a <script type="application/json">.
export const isCode = (p) => p.kind !== 'script' || /^$|module|javascript/i.test(attr(p.tag, 'type') || '');

// A line that says something about the code it's in: not "(function () {".
const COMMON = /^(function|return|const|window|document|this|true|false|null|undefined|else|typeof|script|strict|addEventListener|DOMContentLoaded)$/;
const telling = (line) => (line.match(/[A-Za-z_][\w-]{2,}/g) || []).some((w) => !COMMON.test(w));
export const titleOf = (inside) => {
  const lines = linesOf(text(inside));
  const line = lines.find(telling) || lines[0] || '';
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
};

// Swaps the site's own copy for the local file, in the same place. Everything else on the tag
// (defer, type, data-*) stays; the integrity hash goes, since it's for the other file.
// `gone` is what it took the place of: one item per different thing.
function swap(html, entry, cssOf = () => null) {
  const wanted = matcher(entry.replaces);
  const mine = (p) => wanted.test(p.tag) && !p.tag.includes(BASE);
  let hits = 0;
  const gone = new Map();
  const note = (p) => { hits++; gone.set(addressOf(p) ?? p.inside, p); };
  if (isCss(entry.src)) {
    // A stylesheet may also have a preload link: both are pointed at the local file.
    html = replacePieces(html, 'link', (p, all) => {
      if (!mine(p) || addressOf(p) === null || attr(p.tag, 'as') === 'script') return all;
      note(p);
      return addAttr(dropAttrs(p.tag, 'href', 'integrity', 'crossorigin'), `href="${url(entry.file)}"`);
    });
    const byTag = hits > 0 || pieces(html).some((p) => p.kind === 'style' && mine(p));
    html = replacePieces(html, 'style', (p, all) => {
      if (!(byTag ? mine(p) : wanted.test(p.inside))) return all;
      note(p);
      return linkTo(entry.file);
    });
  } else {
    // First by the tag; failing that, by the code inside, for code pasted into the page with
    // nothing on its tag to go by.
    const byTag = pieces(html).some((p) => p.kind === 'script' && mine(p));
    html = replacePieces(html, 'script', (p, all) => {
      const pasted = addressOf(p) === null;
      if (!(byTag ? mine(p) : pasted && isCode(p) && wanted.test(p.inside))) return all;
      note(p);
      if (hits > 1) return ''; // the site has it twice: ours runs once
      const extra = cssOf(entry);
      // Browsers ignore defer and async on a pasted script. They wouldn't on one with an address.
      const waits = pasted && !/module/i.test(attr(p.tag, 'type') || '') ? ['defer', 'async'] : [];
      return `${extra ? linkTo(extra) : ''}${addAttr(dropAttrs(p.tag, 'src', 'integrity', 'crossorigin', ...waits), `src="${url(entry.file)}"`)}</script>`;
    });
    if (hits) html = replacePieces(html, 'link', (p, all) => (mine(p) && /preload/i.test(attr(p.tag, 'rel') || '') ? '' : all));
  }
  return { html, hits, gone: [...gone.values()] };
}

// Text for "replaces" that picks out this piece of the page and nothing else, or null. For a file,
// the end of its address: "site.min.js", or "v2/site.min.js" if there are several of those. For
// pasted code, its tag's id or a piece of a line, best one that needs no care in a terminal.
export function textFor(html, piece) {
  const address = addressOf(piece);
  let options;
  if (address !== null) {
    const parts = address.split(/[?#]/)[0].split('/');
    options = [...parts.map((_, i) => parts.slice(-i - 1).join('/')), address];
  } else {
    // Plain ASCII, whatever the page's encoding, and no "*": that has a meaning of its own.
    const lines = linesOf(piece.inside).flatMap((l) => l.match(/[\x20-\x29\x2b-\x7e]{4,}/g) || []).map((l) => l.trim());
    const good = lines.filter(telling);
    const easy = good.filter((l) => !/["$`\\!]/.test(l));
    options = [attr(piece.tag, 'id'), ...[easy, good, lines].flatMap((ls) => [...ls.map((l) => l.slice(0, 60).trim()), ...ls.flatMap((l) => l.match(/.{4,60}/g) || []).map((l) => l.trim())])];
  }
  const src = piece.kind === 'script' ? 'x.js' : 'x.css';
  return [...new Set(options)].filter((o) => o?.length > 3 && !o.includes('*')).slice(0, 400).find((replaces) => {
    const { gone } = swap(html, { src, file: src, replaces });
    return gone.length === 1 && (addressOf(gone[0]) ?? gone[0].inside) === (address ?? piece.inside);
  }) ?? null;
}

// "https://cdn.example.com/v2/site.min.js?x" -> "site"
export const stemOf = (address) => address.split(/[?#]/)[0].split('/').pop().replace(/\.(m?js|jsx|tsx?|css)$/i, '').replace(/\.min$/i, '');

// Is this local file a copy of that pasted code, or of a good part of it, give or take edits?
function isCopy(source, inside) {
  const real = (s) => linesOf(s).filter((l) => l.length > 7);
  const theirs = real(text(inside));
  const ours = new Set(real(source));
  const shared = theirs.filter((l) => ours.has(l));
  return shared.join('').length > 40 && (shared.length * 2 >= theirs.length || shared.length * 2 >= ours.size);
}

// Returns { html, swaps, doubled }:
//   swaps      what became of each entry with "replaces":
//                gone       what it took the place of here; empty if nothing matched
//                old        the part of `gone` that isn't the same code as the file
//                copies     how many times the file's own code is pasted into the page as it is
//                newText    set if there's such a copy, but "replaces" doesn't find it: text that does
//                elsewhere  the text is on the page, but not in a script or style
//   doubled    entries added next to a copy the site already has, of the same name or with the same
//              code, and the text that would swap each one
export function rewritePage(html, { entries, page, host, cssOf = () => null, source = () => '' }) {
  const here = entries.filter((e) => onPage(e, page));
  const full = /<!doctype|<html[\s>]|<head[\s>]|<body[\s>]/i.test(html);

  // The site's own security policy would block the preview's reload script.
  html = html.replace(META, (tag) => (/content-security-policy/i.test(attr(tag, 'http-equiv') || '') ? '' : tag));
  const swaps = [];
  for (const entry of here.filter((e) => e.replaces)) {
    const mine = linesOf(source(entry)).join('\n');
    const isMine = (p) => addressOf(p) === null && linesOf(text(p.inside)).join('\n') === mine;
    const copies = mine ? pieces(html).filter((p) => p.kind === (isCss(entry.src) ? 'style' : 'script') && isCode(p) && isMine(p)) : [];
    const r = swap(html, entry, cssOf);
    if (r.hits || full) {
      swaps.push({
        entry, gone: r.gone, old: r.gone.filter((p) => !isMine(p)), copies: copies.length,
        newText: copies.length && !r.gone.some(isMine) ? textFor(html, copies[0]) : null,
        elsewhere: !r.hits && matcher(entry.replaces).test(html)
      });
    }
    html = r.html;
  }
  // Links back to the site stay in the preview. (After the swaps: those go by the page as the site sends it.)
  const h = escapeRe(host);
  html = html
    .replace(new RegExp(`(["'(=])(?:https?:)?//${h}(?=/)`, 'gi'), '$1')
    .replace(new RegExp(`(["'(=])(?:https?:)?//${h}(?=[?#"')])`, 'gi'), '$1/');
  // Pieces of HTML fetched by scripts are left alone: they land in a page that has the code.
  if (!full) return { html, swaps, doubled: [] };

  const added = here.filter((e) => !e.replaces && e.placement !== 'none');
  const theirs = pieces(html).filter((p) => !p.tag.includes(BASE) && isCode(p) && (p.kind !== 'link' || /stylesheet/i.test(attr(p.tag, 'rel') || '')));
  const doubled = added.flatMap((entry) => {
    const names = [stemOf(entry.src), stemOf(entry.name)];
    const same = new Map(theirs.filter((p) => (p.kind !== 'script') === isCss(entry.src)).flatMap((p) => {
      const address = addressOf(p);
      return (address === null ? isCopy(source(entry), p.inside) : names.includes(stemOf(address))) ? [[address ?? p.inside, p]] : [];
    }));
    return same.size ? [{ entry, copies: [...same.values()].map((p) => ({ address: addressOf(p), text: textFor(html, p) })) }] : [];
  });

  const head = [`<script src="${url('reload.js')}"></script>`, ...added.map(cssOf).filter(Boolean).map(linkTo),
    ...added.filter((e) => e.placement === 'head').map((e) => tagFor(e, entries))].join('\n') + '\n';
  const foot = added.filter((e) => e.placement === 'footer').map((e) => `${tagFor(e, entries)}\n`).join('');

  const insert = (at, text) => `${html.slice(0, at)}${text}${html.slice(at)}`;
  const before = html.search(/<\/head\s*>/i);
  const body = html.search(/<body[\s>]/i);
  const start = html.match(/<head(?:\s[^>]*)?>|<html(?:\s[^>]*)?>|<!doctype[^>]*>/i);
  html = insert(before !== -1 ? before : body !== -1 ? body : start.index + start[0].length, head);
  const end = html.toLowerCase().lastIndexOf('</body');
  html = insert(end === -1 ? html.length : end, foot);
  return { html, swaps, doubled };
}
