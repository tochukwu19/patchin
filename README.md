# Patchin

**A dev server for sites that don't have one.**

Write CSS and JavaScript in your own editor and see it on the real site, before you publish. Patchin
is for Webflow, Squarespace, a client's CMS and other sites you can't run on your machine. It opens
the real site at a local address with your code in it, and updates when you save.

Try it on its own site: [patchin.tochukwu.dev](https://patchin.tochukwu.dev)

Put your files in a `src/` folder, and from the folder above it:

```bash
patchin example.webflow.io
```

```
patchin 0.3.0   https://example.webflow.io

  · src/look.css         every page, in <head>
  · src/site.js          every page, before </body>
  · src/pages/about.js   /about, before </body>

Open     http://example-webflow-io.localhost:4173/
```

## Install

With Node 22 or newer:

```bash
npm install -g patchin
```

For `--tunnel` you also need
[cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
(free, no account). On a Mac: `brew install cloudflared`.

## Fixing code that's already on the site

For code that lives in the site itself, like Webflow's custom code boxes, when you don't have the
original:

**1. Get it.** `pull` lists the scripts and styles on a page. Give it the numbers you want:

```bash
patchin pull example.com/pricing
```

```
Pasted into the page
  1  style   lines 9-14   in <head>  .menu-open .nav-links { display: flex; }
  2  script  lines 62-72  in <body>  Analytics: window.dataLayer = window.dataLayer || [];
  3  script  lines 75-117 in <body>  Site interactions: // Mobile menu

Loaded from a file
  4  style   /css/site.css
```

```bash
patchin pull example.com/pricing 3
```

That saves it as `src/site-interactions.js` and sets it up to take the place of the original. It never
overwrites a file you already have. The line numbers are the live page's own, so if the
browser's console shows an error there at `(index):64`, it's in number 2.

Keep a copy of the original, or commit it to git, before you change it. Once you publish, the site
doesn't have it any more.

**2. Fix it.** Run `patchin example.com/pricing`, edit the file, and watch the real page.

**3. Put it back.** Copy the file from `src/`, as it is, over the old code in the site's custom code box:
between the same `<script>` tags, leaving everything else in that box alone. If there's a box for the
head and one for the footer, `in <head>` or `in <body>` in the list says which.

**4. Check it.** Publish, then reload the preview. In the terminal, Patchin says whether it went right:
`✓ src/site-interactions.js is live`, or that the old code is still there too, or that yours is in twice.

Files the site loads (4 above) can be pulled as well. If one is minified, so is what you get: the
code it was made from isn't on the site.

## Which code goes where

With no files named, it uses what it finds in the current folder:

| File | Goes on |
|---|---|
| `src/anything.js`, `.ts`, `.css` | every page |
| `src/pages/about.js` | `/about` |
| `src/pages/blog/post.js` | `/blog/post` |
| `src/pages/home.js` or `index.js` | `/` |

- CSS goes in `<head>`, JavaScript before `</body>`.
- Imports are bundled in. A file that another one imports isn't loaded by itself as well.
- Files you add or delete while it runs are picked up, unless a config lists the files (see below).
- Without a `src/` folder, the files next to you are used. Or name them, and they go on every page:
  `patchin example.com js/menu.js css/menu.css`.

The site can be one on your own computer too: `patchin http://localhost:3000`.

## Taking the place of code on the site

`pull` sets this up for you. To do it with a file you already have, name some text from the site's
copy:

```bash
patchin example.com --replace src/site.js=site.min.js
```

The text can be part of the site's `<script>`, `<link>` or `<style>` tag, such as a file name or an
`id`. For code pasted into the page, use a piece of the code between the tags:
`--replace "src/menu.js=function openMenu"`. A comment above the tag isn't part of the code. `*`
matches anything within a word: `site.*.js`.

- **It takes the place of the whole script**, so your file needs everything the original has, not just
  the part you're changing.
- **When it starts**, Patchin says what each file took the place of, or that nothing matched.
- **If the text matches two different scripts**, both are swapped out, and it says so. Use a longer
  piece of the right one: `--replace src/site.js=dist/site.min.js`.
- **If you don't swap**, and the site has a copy of your file, both run. It warns you when it sees the
  same file name or the same code.

## Plain scripts and bundles

- **A file without imports or exports runs as it's written**, just as it would between `<script>`
  tags. Its functions and variables are there for the page's other scripts. Two such files can't both
  declare the same `const`; add `export {}` to one to keep it to itself.
- **A file with imports is bundled**, npm packages included. What it declares stays inside. To share
  something from it, set it on `window`.

Leave the `<script>` and `<style>` tags themselves out of your files.

## While it runs

- **CSS** changes swap in without a reload. **JavaScript** changes reload the page.
- **Build errors**, like a typo, show on the page and in the terminal. The page keeps the last version
  that worked. Errors while your code runs are in the browser's console, as usual.
- **Source maps** are on, so errors in your code point at your own files.
- **Forms and logins are real.** They go to the site, so a form you send is really sent.
- **`--tunnel`** adds a public https link, to look at the preview on a phone or show it to a colleague.
  It works until you stop. Everyone who opens it sees a page first, saying it's a preview and not the
  real site. Logins don't work on it, and neither do forms that send to the site itself, so test those
  on your own computer. Forms that a page's scripts send to another address, as Webflow's do, can
  still really send. (Not tried on Windows yet.)

Only your computer can open the preview, unless you use `--tunnel`. Each site gets its own
`….localhost` address so that one site's cookies never reach another. Plain `localhost` works too,
but without logins.

## Shipping it

Patchin doesn't publish anything. How your code goes live depends on what it is:

- **A plain script or stylesheet:** paste the file from `src/` into the site's custom code box, inside
  a `<script>` or `<style>` tag. Use the readable file, not a minified one: that box may be the only
  copy the next person has.
- **Imports or TypeScript:** `patchin build` writes the finished files to `dist/`, minified. Keep `src/`
  somewhere safe, like a git repository, because you can't get it back from those.
- **Code you keep changing:** host the file yourself, on anything that deploys from git, and add one
  tag for it to the site. After that you preview with `--replace`, and pushing updates the live site.
- **Code that already has a way to deploy:** keep using that.

## Config (optional)

`pull` and `--save` write `patchin.config.json`; after that, plain `patchin` is enough. Edit it for anything
the folder layout can't say:

```json
{
  "site": "https://example.webflow.io",
  "entries": {
    "site": { "src": "src/site.js", "replaces": "site.min.js" },
    "post": { "src": "src/post.js", "page": "/blog/*" },
    "boot": { "src": "src/boot.js", "placement": "head", "defer": false }
  }
}
```

| Key | Meaning |
|---|---|
| `src` | The file. The only one required. |
| `page` | One page (`/about`), or everything under one (`/blog/*`). Default: every page. |
| `placement` | `head`, `footer`, or `none`: available to your other code but not put on the page. |
| `replaces` | Text in the site's own tag, as with `--replace`. |
| `defer` | `false` runs a script as soon as it's reached, for code that must beat the first paint. |
| `attributes` | Extra attributes for the tag. `{url:post}` becomes the address of the entry `post`. |
| `esbuild` | [esbuild options](https://esbuild.github.io/api/) for this file. `{ "format": "esm" }` for a `type="module"` script that imports from an address. |

With `entries`, only those files are used, so add new ones there. Leave it out to keep finding them
by folder. (`pull` writes `entries`, and so does `--save` together with file names or `--replace`.)

## What it doesn't do

- **Serve a plain folder of HTML.** `npx live-server` does that in one command.
- **Sites behind a bot check or a company sign-in on another domain.** The sign-in ends on the real
  site, not in the preview.
- **WebSockets and service workers** on the site's own domain. They're off in the preview.
- **Pull from a page behind a login.** `pull` sees what a visitor who isn't signed in would.
- **Hide Webflow's "Made in Webflow" badge.** Webflow adds it when a `webflow.io` site is seen at any
  other address, so it can show up in the preview only.
- **Webflow's own forms** post to webflow.com, which accepts requests from other addresses. Its
  spam check may still refuse them; not tested.

## Working on it

`npm test` runs the real command against a small local site, in a few seconds, without network.
`npm run test:browsers firefox` (or `safari`, `chrome`) does the same in a real browser; it needs that
browser's WebDriver. GitHub runs both on Mac, Windows and Linux for every push.

| File | Does |
|---|---|
| `bin/patchin.js` | The command: arguments, messages, starting and stopping |
| `lib/pull.js` | `pull`: lists a page's code and saves pieces of it |
| `lib/code.js` | Finds your code, bundles it, rebuilds on save |
| `lib/server.js` | The preview server: passes everything through, except pages |
| `lib/page.js` | Puts your code into a page's HTML |
| `lib/client.js` | Runs in the page: reloads, and shows errors |
| `lib/tunnel.js` | `--tunnel` |
| `lib/config.js` | The config file, and the tool's name (`NAME`) |

## Licence

[MIT](LICENSE)
