// The local code: finding it, bundling it, and rebuilding on save. Bundles stay in memory, so
// nothing is written to the project and nothing from an earlier session can be served.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { BASE, isCode, isCss, makeEntries } from './config.js';

const NOT_CODE = /^\.|\.d\.ts$|\.(config|test|spec)\.\w+$/;
const ASSETS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'woff', 'woff2', 'ttf', 'otf'];

// With no list to go by: every JS/TS/CSS file directly in src/ (or here, without a src/) goes on
// every page, and pages/about.js goes on /about (home.js or index.js: /). Files that another one
// imports are left out later, once esbuild has said what imports what.
export function findCode(cwd) {
  const root = fs.existsSync(path.join(cwd, 'src')) ? 'src' : '.';
  const list = (dir, recursive) => {
    const full = path.join(cwd, dir);
    if (!fs.existsSync(full)) return [];
    return fs.readdirSync(full, { withFileTypes: true, recursive })
      .filter((d) => d.isFile() && isCode(d.name) && !NOT_CODE.test(d.name))
      .map((d) => path.relative(full, path.join(d.parentPath, d.name)).split(path.sep).join('/'))
      .sort();
  };
  const found = {};
  for (const f of list(root, false)) found[f] = { src: path.join(root, f) };
  for (const f of list(path.join(root, 'pages'), true)) {
    const route = f.replace(/\.\w+$/, '').replace(/^home$/, 'index').replace(/(^|\/)index$/, '');
    found[`pages/${f}`] = { src: path.join(root, 'pages', f), page: `/${route}` };
  }
  return makeEntries(found, cwd);
}

function options(entry, cwd) {
  return {
    entryPoints: [`./${entry.src}`],
    outfile: path.join(cwd, 'dist', entry.file),
    absWorkingDir: cwd,
    bundle: true,
    write: false,
    metafile: true,
    format: 'iife',
    target: 'es2018',
    logLevel: 'silent',
    loader: Object.fromEntries(ASSETS.map((ext) => [`.${ext}`, 'file']))
  };
}

// In CSS, url(/images/bg.png) means the site's file, not one at the root of this disk. So does
// import "/js/x.js" in a module that's kept as one ("format": "esm"), unless it's really a file here.
// (esbuild's own `external: ['/*']` won't do: it matches every local import's full path too.)
const sitePaths = {
  name: 'site-paths',
  setup(b) {
    const module = b.initialOptions.format === 'esm';
    b.onResolve({ filter: /^\// }, ({ path: at, kind }) => (kind === 'url-token' || (module && /import/.test(kind) && kind !== 'import-rule' && !fs.existsSync(at)) ? { path: at, external: true } : null));
  }
};

// Code copied out of a page along with its tags. esbuild would call it broken JSX.
const strayTags = (cwd) => ({
  name: 'stray-tags',
  setup(b) {
    b.onLoad({ filter: /\.(m?js|ts|css)$/ }, ({ path: file }) => {
      if (file.includes(`${path.sep}node_modules${path.sep}`)) return null;
      const text = fs.readFileSync(file, 'utf8');
      const m = text.match(/^(?:\s|<!--[\s\S]*?-->)*<(script|style)\b.*/i);
      if (!m) return null;
      const line = m[0].split('\n').length;
      return { errors: [{
        text: `This is an HTML tag. Take the <${m[1].toLowerCase()}> and </${m[1].toLowerCase()}> tags out, and keep the code between them.`,
        location: { file: path.relative(cwd, file).split(path.sep).join('/'), line, column: 0, lineText: text.split('\n')[line - 1] }
      }] };
    });
  }
});

// A file with no imports or exports is a plain script, and runs just as it would between <script>
// tags: what it declares is there for the page's other scripts. (A bundle is wrapped in a function,
// which hides all of that, and drops functions its own file never calls.) Its syntax is left as it
// is too: converting it can add helpers, which would be globals here.
// Libraries that work both ways ("typeof module") count as plain. A setting that only makes sense
// for a bundle keeps it one.
const FOR_BUNDLES = ['bundle', 'format', 'globalName', 'external', 'packages', 'alias', 'inject', 'conditions', 'mainFields', 'resolveExtensions', 'nodePaths', 'treeShaking', 'plugins'];
async function asWritten(entry, cwd, result, extra) {
  const inputs = Object.entries(result.metafile?.inputs || {});
  if (isCss(entry.src) || inputs.length !== 1 || FOR_BUNDLES.some((k) => k in entry.esbuild)) return result;
  const { format, imports } = inputs[0][1];
  if (imports.some((i) => i.path !== '<runtime>') || format === 'esm') return result;
  if (format === 'cjs' && !/\btypeof\s+(module|exports|define)\b/.test(fs.readFileSync(path.join(cwd, entry.src), 'utf8'))) return result;
  const plain = await esbuild.build({ ...options(entry, cwd), bundle: false, format: undefined, target: 'esnext', ...extra, ...entry.esbuild });
  return { ...plain, warnings: result.warnings };
}

// CSS that a JS file imports comes out of esbuild as a second file. It gets a name of its own so
// it can't collide with a CSS entry.
const importedCss = (entry) => entry.file.replace(/\.js$/, '.imported.css');

function filesFrom(entry, outputs) {
  const stem = entry.file.replace(/\.\w+$/, '');
  return new Map(outputs.map((f) => {
    const base = path.basename(f.path);
    return [!isCss(entry.src) && base === `${stem}.css` ? importedCss(entry) : base, Buffer.from(f.contents)];
  }));
}

// The entries nobody else imports. (Two files importing each other both stay.)
function leaveOutImported(items) {
  const inputs = new Map(items.map((i) => [i.entry.src, i.inputs]));
  return items.filter(({ entry }) => !items.some((other) => other.entry.src !== entry.src
    && other.inputs.has(entry.src) && !inputs.get(entry.src).has(other.entry.src)));
}

const hash = (parts) => parts.reduce((h, part) => h.update(part), crypto.createHash('sha1')).digest('hex');
const digest = (files, css) => hash([...files].filter(([name]) => isCss(name) === css).flat());
const inputsOf = (result) => new Set(Object.keys(result.metafile?.inputs || {}));
const place = (m) => (m.location ? `${m.location.file}:${m.location.line}:${m.location.column + 1}` : '');

// Rebuilds on save. `find` (optional) is called again as the preview runs, so files added or
// removed while it's open are picked up; without it the list is fixed.
export async function watchCode({ entries, find, cwd, log }) {
  const items = new Map(); // src -> { entry, ctx, files, js, css, inputs, errors, warned, waiting }
  let announce = false; // true once every first build is done

  async function add(entry) {
    const item = { entry, ctx: null, files: new Map(), js: '', css: '', inputs: new Set(), errors: [], warned: '', waiting: [] };
    items.set(entry.src, item); // before anything is awaited, so tags keep the order of the list
    let first;
    const built = new Promise((r) => (first = r));
    item.ctx = await esbuild.context({
      ...options(entry, cwd),
      publicPath: BASE,
      sourcemap: 'inline',
      ...entry.esbuild,
      plugins: [sitePaths, strayTags(cwd), {
        name: 'watch',
        setup(b) {
          b.onEnd(async (result) => {
            if (!result.errors.length) result = await asWritten(entry, cwd, result, { publicPath: BASE, sourcemap: 'inline' }).catch((err) => ({ ...result, errors: err.errors || [{ text: err.message }] }));
            // A file that another one imports is reported there, not twice. Which files those are is
            // only known after every first build, so what those have to say waits.
            const say = (text) => { if (!announce) item.waiting.push(text); else if (active().includes(item)) log(text); };
            const failedBefore = item.errors.length > 0;
            const warnings = esbuild.formatMessagesSync(result.warnings, { kind: 'warning', color: false }).join('').trimEnd();
            if (warnings && warnings !== item.warned) say(warnings);
            item.warned = warnings;
            if (result.errors.length) {
              item.errors = result.errors.map((m) => ({ at: place(m), text: m.text, code: m.location?.lineText || '' }));
              // A failed build doesn't list its imports, but a broken one is named in the error.
              item.inputs = new Set([...item.inputs, ...result.errors.map((m) => m.location?.file).filter(Boolean)]);
              const text = esbuild.formatMessagesSync(result.errors, { kind: 'error', color: false }).join('').trimEnd();
              say(`✗ ${entry.src} didn't build${item.files.size ? ' (the page keeps the last version that did)' : ''}\n${text}`);
            } else {
              const files = filesFrom(entry, result.outputFiles);
              const again = item.files.size > 0;
              // Whether there's a stylesheet counts as JS: a new tag needs a new page.
              Object.assign(item, { files, js: digest(files, false) + files.has(importedCss(entry)), css: digest(files, true), inputs: inputsOf(result), errors: [] });
              if (failedBefore) say(`✓ ${entry.src} builds again`);
              else if (announce && again) say(`↻ ${entry.src}`);
            }
            first();
          });
        }
      }]
    });
    await item.ctx.watch();
    await built;
  }

  const active = () => (find ? leaveOutImported([...items.values()]) : [...items.values()]);

  let refreshing = null;
  let complaint = '';
  async function refresh() {
    if (!find) return;
    refreshing ||= (async () => {
      let now;
      try {
        now = find();
        complaint = '';
      } catch (err) { // two files that would get the same name, say: carry on with the ones we have
        if (err.message !== complaint) log(`! ${err.message}`);
        complaint = err.message;
        return;
      }
      const srcs = new Set(now.map((e) => e.src));
      for (const [src, item] of items) {
        if (srcs.has(src)) continue;
        items.delete(src);
        log(`- ${src}`);
        await item.ctx?.dispose();
      }
      for (const entry of now) {
        if (items.has(entry.src)) continue;
        await add(entry);
        if (announce) log(`+ ${entry.src}`);
      }
    })().finally(() => (refreshing = null));
    return refreshing;
  }

  await Promise.all(entries.map(add));
  announce = true;
  for (const item of active()) item.waiting.forEach(log);

  return {
    refresh,
    entries: () => active().map((i) => i.entry),
    failed: () => active().filter((i) => i.errors.length).map((i) => i.entry.src),
    // What's in the file itself, to compare with what's on the page.
    source(entry) {
      try { return fs.readFileSync(path.join(cwd, entry.src), 'utf8'); } catch { return ''; }
    },
    // Extra stylesheet a JS entry brings along, if any.
    cssOf: (entry) => (!isCss(entry.src) && items.get(entry.src)?.files.has(importedCss(entry)) ? importedCss(entry) : null),
    // A bundle by its served name. One that has never built is empty, not missing: the page still
    // loads, and the error is shown on it.
    file(name) {
      for (const item of items.values()) {
        if (item.files.has(name)) return item.files.get(name);
        if (item.entry.file === name) return Buffer.alloc(0);
      }
      return null;
    },
    // What the page is running: `js` or `css` changes exactly when the page has to.
    state: () => ({
      js: hash(active().map((i) => i.entry.src + i.js)),
      css: hash(active().map((i) => i.css)),
      errors: active().flatMap((i) => i.errors)
    }),
    close: () => Promise.all([...items.values()].map((i) => i.ctx?.dispose()))
  };
}

// The entries that go on the page by themselves, without the files that others import.
export async function withoutImported(entries, cwd) {
  const items = await Promise.all(entries.map(async (entry) => {
    const result = await esbuild.build({ ...options(entry, cwd), ...entry.esbuild, plugins: [sitePaths] }).catch(() => ({}));
    return { entry, inputs: inputsOf(result) };
  }));
  return leaveOutImported(items).map((i) => i.entry);
}

// `build`: the same bundles, minified, as files to put wherever the site loads its code from.
export async function buildCode({ entries, found, cwd }) {
  const results = await Promise.allSettled(entries.map(async (entry) => {
    const small = { minify: true, legalComments: 'none' };
    const bundled = await esbuild.build({ ...options(entry, cwd), ...small, ...entry.esbuild, plugins: [sitePaths, strayTags(cwd)] });
    const result = await asWritten(entry, cwd, bundled, small);
    return { entry, files: filesFrom(entry, result.outputFiles), inputs: inputsOf(result) };
  }));
  const failed = results.filter((r) => r.reason).map((r) => r.reason);
  if (failed.length) {
    const other = failed.find((err) => !err.errors);
    if (other) throw other;
    // A broken file that several others import is one error.
    const errors = new Map(failed.flatMap((err) => err.errors).map((e) => [place(e) + e.text, e]));
    throw Object.assign(new Error("It didn't build."), { errors: [...errors.values()] });
  }
  const items = results.map((r) => r.value);
  const written = [];
  fs.mkdirSync(path.join(cwd, 'dist'), { recursive: true });
  for (const item of found ? leaveOutImported(items) : items) {
    for (const [name, contents] of item.files) {
      fs.writeFileSync(path.join(cwd, 'dist', name), contents);
      written.push({ file: `dist/${name}`, bytes: contents.length });
    }
  }
  return written;
}
