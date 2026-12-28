// The name lives here once: the config file, the preview's own path and the messages follow it.
import fs from 'node:fs';
import path from 'node:path';

export const NAME = 'patchin';
export const CONFIG_FILE = `${NAME}.config.json`;
export const BASE = `/__${NAME}`;

export const isCss = (file) => /\.css$/i.test(file);
export const isCode = (file) => /\.(m?js|jsx|tsx?|css)$/i.test(file);
export const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

// An argument as it has to be typed in a terminal.
export const quoted = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : /["$`\\!]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : `"${s}"`);
const posix = (p) => p.split(path.sep).join('/');

// The bundle's name in the preview and in dist/.
export const servedAs = (name, src) => `${name.replace(/\.(m?js|jsx|tsx?|css)$/i, '').replace(/[^\w.-]+/g, '-')}.${isCss(src) ? 'css' : 'js'}`;

// One piece of local code and where it goes on the page:
//   src          the file; whatever it imports is bundled in
//   placement    "head" (default for CSS), "footer" (default for JS), or "none": served but not
//                put on the page, because another file loads it (see attributes)
//   page         "/about", or "/blog/*" for everything under it; left out = every page
//   replaces     text in the site's own <script>/<link>/<style> tag, or in code pasted into the page:
//                it's swapped for this file, where it stands. "*" matches anything within a word
//   defer        false = run as soon as it's reached (scripts are deferred by default)
//   attributes   extra tag attributes; "{url:name}" becomes another entry's address
//   esbuild      per-file esbuild options
export function makeEntry(name, raw, cwd) {
  const fail = (why) => { throw new Error(`"${name}": ${why}`); };
  if (!raw || typeof raw.src !== 'string') fail('needs "src", the file to load.');
  const full = path.resolve(cwd, raw.src);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) fail(`no file at ${raw.src}`);
  if (!isCode(raw.src)) fail(`${raw.src} isn't JavaScript, TypeScript or CSS.`);
  const placement = raw.placement ?? (isCss(raw.src) ? 'head' : 'footer');
  if (!['head', 'footer', 'none'].includes(placement)) fail('"placement" must be "head", "footer" or "none".');
  if (raw.page !== undefined && !String(raw.page).startsWith('/')) fail('"page" must start with "/", like "/about" or "/blog/*".');
  if (raw.replaces !== undefined && (typeof raw.replaces !== 'string' || !raw.replaces.replace(/\*/g, '').trim())) {
    fail('"replaces" must be text from the tag it replaces, like "site.min.js".');
  }
  return {
    name,
    src: posix(path.relative(cwd, full)),
    file: servedAs(name, raw.src),
    placement,
    page: raw.page,
    replaces: raw.replaces,
    defer: raw.defer !== false,
    attributes: raw.attributes || {},
    esbuild: raw.esbuild || {}
  };
}

export function makeEntries(map, cwd) {
  const entries = Object.entries(map).map(([name, raw]) => makeEntry(name, raw, cwd));
  const taken = new Map();
  for (const e of entries) {
    if (taken.has(e.file)) throw new Error(`${taken.get(e.file)} and ${e.src} would both be served as ${e.file}: rename one.`);
    taken.set(e.file, e.src);
  }
  return entries;
}

// The config as it's written: { site, entries } or null when there's none here.
export function readConfig(cwd) {
  const file = path.join(cwd, CONFIG_FILE);
  if (!fs.existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${CONFIG_FILE} isn't valid JSON: ${err.message}`);
  }
  return { site: raw.site || null, entries: raw.entries || null };
}

// The same, with the entries checked and filled in. `entries` is null when the config doesn't list
// any: the code is then found by looking (findCode in code.js).
export function loadConfig(cwd) {
  const config = readConfig(cwd);
  return config && { ...config, entries: config.entries && makeEntries(config.entries, cwd) };
}

const write = (cwd, config) => fs.writeFileSync(path.join(cwd, CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);

// Only what differs from the defaults, so the file stays readable.
const written = (entries) => Object.fromEntries(entries.map((e) => [e.name, {
  src: e.src,
  ...(e.placement !== (isCss(e.src) ? 'head' : 'footer') && { placement: e.placement }),
  ...(e.page && { page: e.page }),
  ...(e.replaces && { replaces: e.replaces })
}]));

export const saveConfig = (cwd, { site, entries }) => write(cwd, { site, ...(entries && { entries: written(entries) }) });

// Adds to the config as it stands, whatever else is in it. `found` is the code that was loaded
// without a list: once there's a list, it has to be on it.
export function addEntries(cwd, { site, found, added }) {
  const file = path.join(cwd, CONFIG_FILE);
  const config = { site, ...(fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8'))) };
  const entries = { ...(config.entries || written(found)) };
  // A fresh copy of a file that's already listed keeps what was set for it.
  for (const [name, entry] of Object.entries(added)) entries[name] = { ...(entries[name]?.src === entry.src && entries[name]), ...entry };
  write(cwd, { ...config, entries });
}

const normPage = (p) => p.replace(/\/+$/, '') || '/';

export function onPage(entry, page) {
  if (!entry.page) return true;
  if (entry.page.endsWith('*')) return page.startsWith(entry.page.slice(0, -1));
  return normPage(entry.page) === normPage(page);
}
