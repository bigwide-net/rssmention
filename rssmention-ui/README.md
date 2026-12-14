# rssmention-ui

A single-page website for a [rssmention](../README.md) forum, rendered in the visitor's browser from the
forum's `/.well-known/host-meta.json` and the JSON Feeds it lists, without any server code. It is to
rssmention what [webpup](https://github.com/bigwide-net/webpup) is to a PUPS domain:

- the forum's **header**: avatar, name and summary (RFC-6 site properties of `host-meta.json`);
- the **start page**: the forum's home page (Markdown) and its boards, each with its newest post;
- a **board**: its posts as a list of threads (title or excerpt, author, time, number of comments), with
  archive pages for older posts ([RFC-13](https://github.com/bigwide-net/RFCs/blob/main/RFC-13-JSON-Feed-Archives.md));
  **Follow** (the reader-independent follow dialog, with the board's JSON Feed and a link to switch to
  its RSS version) and **New post**;
- a **post**: rendered like Downread's reader (images, audio and video, embeds), then its **comment tree**:
  nested, collapsible, with permalinks, mentions shown as links, and **Reply** under every post and comment;
  the **reactions** to posts and comments ([RFC-16](https://github.com/bigwide-net/RFCs/blob/main/RFC-16-Reactions.md)):
  where the board allows one or two reactions, each with its count; otherwise the total with the three most
  frequent ones, which opens a popup with all of them by count. The forum shows reactions, but can't send them;
- **pages**: further Markdown files registered in `host-meta.json`, as tabs;
- optionally a **theme selector** with six themes to try.

Posting works as everywhere in rssmention ([RFC-4](https://github.com/bigwide-net/RFCs/blob/main/RFC-4-Feed-Submissions.md)):
from the author's own feed, with a webmention. **Reply** and **New post** open a panel that recommends a
feed reader that supports rssmention, like [Downread](https://downread.com/) (`READER` in `src/reply.ts`),
and tells people to add the forum's `@host` there. Behind **Technical details**, for those who post from a
feed of their own: the address to reply to (`inReplyTo` and the webmention's target) and the endpoint,
each with a Copy button. The buttons appear only where the board accepts it (`_submissions.policies`), not
on posts with `allowComments: false`, and not below `comments.maxDepth`.

## Files

| File | |
| --- | --- |
| `index.html` | The page. Loads the three files below by absolute path, so rssmention-ui must be at the domain root. |
| `rssmention-ui.js` | The script (about 115 KB). |
| `rssmention-ui.css` | The default look, light and dark. |
| `theme.css` | Empty. Replace it with a theme (see `themes/`) or your own CSS. |
| `rssmention-themes/` | Optional: the themes for the theme selector (`index.json`, `<id>.css`, `<id>.jpg`). |
| `rssmention-ui-config.json` | Optional settings, see below. Not in `dist/`: without it, the page shows the theme selector. |

`npm run build` writes them to `dist/`.

## Installing

**With rssmention** (the usual way): set `ui: "rssmention-ui/dist"` in rssmention's config, and a `theme` per
forum if you like. rssmention then serves the page on each forum's host, with the forum's theme and
without the theme selector. See "The web interface" in [rssmention's README](../README.md#forums).

**On any static server**: copy the files from `dist/` to the root of the forum's host, next to
`/.well-known/host-meta.json`. The boards' feeds may be on another host (rssmention's `baseUrl`): they are
read with CORS, which rssmention allows. Two optional things make the URLs nicer:

- **`/` serves `/index.html`.** Otherwise the start page is `/index.html`.
- **`/p/*` serves `/index.html`** (an internal rewrite, not a redirect). Then pages have URLs like
  `/p/board/general` instead of `/index.html?show=board&board=general`. rssmention does this.

rssmention-ui finds out by itself what the server does: it requests `/p/rssmention-ui-probe` and `/` and checks
whether they return its `index.html` (by the `<meta name="generator" content="rssmention-ui">` line, so keep
it). The answer is kept in the browser's localStorage for 7 days.

## URLs

| Page | With the `/p/*` rewrite | Without |
| --- | --- | --- |
| Start page | `/` | `/index.html` |
| Board `general` | `/p/board/general` | `/index.html?show=board&board=general` |
| Archive page 3 of `general` | `/p/board/general/archive/3` | `/index.html?show=board&board=general&archive=3` |
| A post | `/p/board/general/post/<id>` | `/index.html?show=post&board=general&post=<id>` |
| A post in archive 3 | `/p/board/general/archive/3/post/<id>` | `…&post=<id>&archive=3` |
| A comment | its post's page + `#<comment id>` | the same |
| The page `rules.md` | `/p/page/rules` | `/index.html?show=page&name=rules` |

- A board's name is the group of its rssmention feed (`/groups/<group>/posts.json`), else the feed's file
  or directory name.
- Archive pages are numbered like the archives (page 3 is `posts.000003.json`); the numbers never change,
  so these links stay valid. A post's link names its archive when it is in one; a post page without it
  looks in the feed file and the six newest archives.
- A forum with a single board and no home page shows the board as its start page.
- Links to pages of the forum don't reload the page (`pushState`); Back and Forward restore the scroll
  position. A link to a comment in a collapsed thread opens the thread.

## What it reads

- `/.well-known/host-meta.json` of the page's own origin:

  | | Used for |
  | --- | --- |
  | links with `rel` `https://bigwide.net/ns/feed` | The boards, in their order: JSON Feeds on any host. The link's `titles` (the forum's language, else `default`) name them, else the feed's title. Links of another type (RSS) are left out. |
  | links with `rel` `https://bigwide.net/ns/pages` (or the former `…/webpup-pages`) | Markdown files of the same origin. The one with the property `https://bigwide.net/ns/webpup-homepage` is the home page, on the start page; the others are tabs, unless `https://bigwide.net/ns/webpup-hidden` is `"true"` (then only linked). |
  | `https://bigwide.net/ns/title`, `…/name` | The forum's name |
  | `https://bigwide.net/ns/summary` | The line under the name, and the meta description |
  | `https://bigwide.net/ns/avatar`, `…/banner` | The avatar (also the favicon), the banner |
  | `https://bigwide.net/ns/theme-color` | The accent color, unless `theme.css` has any rules |
  | `https://bigwide.net/ns/language` | `<html lang>` |
  | `https://bigwide.net/ns/webpup-footer` | A Markdown file shown at the bottom of every page |

- The boards' feeds (rssmention's posts feeds): `_submissions` (where and how to post), `_archive`
  (`archive_url`, `archive_template`, `archive_size`), and per item `_source.comments` (`feedUrl`,
  `count`, `total`), `_source.markdown`, `_source.accounts.socialspec` (the author's handle, linked to
  their domain), `_commenting.allowComments` and `_reactions` (RFC-16 counts; `_submissions.policies.reactions`
  says which reactions the board allows). Archives are loaded when a page needs them.
- The **comment feeds**: every post and comment has a feed of its direct replies (`_source.comments.feedUrl`).
  A post page loads its tree breadth first, six feeds at a time and at most 40 in all; replies beyond that
  get a "Show n replies" button, which loads up to 20 more. Comments without replies cost no request.
  Comment bodies are rendered from `_source.markdown`, else the HTML, as DOM only (never `innerHTML`).
- `/rssmention-ui-config.json`, if it exists.

## Configuration

`rssmention-ui-config.json`:

```json
{ "embeds": "on", "theme-selector": false }
```

- `embeds`: YouTube videos, embedded posts and other third-party content in posts. `"on"` (default): shown
  at once. `"consent"`: behind an overlay until the visitor allows the service (remembered in their
  browser). `"off"`: players are removed, embedded posts stay plain quotes.
- `theme-selector`: the row of themes above the footer. A click puts a theme on the page until it is
  reloaded; the text under the row says which file to copy to `theme.css`. **On while there is no
  `rssmention-ui-config.json`**, so a new site shows it; with a config file, only if it says `true`.
  rssmention serves `{"theme-selector": false}`.

## Keyboard

**j** or **n** goes to the next item, **k** or **p** to the previous one: on a board the threads, on a
post's page the post and the top-level comments. The keys do nothing while a dialog is open or a text
field has the focus.

## Themes

Every color, font and size of `rssmention-ui.css` is a `--fb-*` custom property (listed at the top of
`src/rssmention-ui.css`), and `theme.css` is loaded after it. A theme is a `theme.css` that sets them, or
restyles anything else. Dark mode follows the system unless `<html data-theme="light|dark">` says
otherwise. `themes/` has six sober themes: Paper, Slate, Compact, Classic, Sidebar and High contrast.
See [themes/README.md](themes/README.md).

## Development

```bash
git clone https://github.com/bigwide-net/lib ../../lib && (cd ../../lib && npm install)   # once
bin/dev.sh               # debug build + dev server on :8097 with the example forum, plain URLs
bin/dev.sh --rewrite     # ... with the /p/* rewrite (pretty URLs), as rssmention serves it
bin/dev.sh --rewrite --port 8098 --theme themes/classic.css --data ../my-forum
npm test                 # jest (jsdom)
npm run typecheck
npm run build            # production build into dist/
node scripts/make-example.mjs      # regenerate example/
node scripts/make-thumbnails.mjs [theme ...]   # theme thumbnails into themes/thumbs/ (needs a build, Chrome, macOS)
```

The dev server (`scripts/serve.mjs`) serves rssmention-ui from `dist/` and the example forum from `example/`
with CORS, as rssmention serves its feeds, and replaces `https://forum.example` in the data with its own
origin. The example (`scripts/make-example.mjs`) has three boards, archives, nested comments down to the
maximum depth, a titleless post, a closed post, a home page and a rules page.

### Source

TypeScript in `src/`, bundled with esbuild:

- `router.ts`: the URL scheme (both styles), detecting the server's style, navigation without reload.
- `data.ts`: `host-meta.json`, the boards, RFC-13 archives, pages, the config; the feed cache.
- `jsonfeed.ts`: JSON Feed items with rssmention's extensions, as posts of postviewer; excerpts. Every view
  shows an item in its thread, so bodies and excerpts lose the `without-extension-source-inreplyto`
  fallback (RFC-8) first.
- `view.ts`: header, navigation, start page, pages, footer; `board.ts`: the thread list and archive
  pages; `post.ts`: the post page; `comments.ts`: loading and rendering the comment tree;
  `reply.ts`: the Reply / New post panel (the recommended reader, the technical details); `reactions.ts`:
  the reactions under posts and comments, and their popup.
- `follow.ts`: the follow dialog; `themes.ts`: the theme color and the theme selector; `keys.ts`: j/k.

It uses three libraries of [bigwide-net/lib](https://github.com/bigwide-net/lib), checked out next to the
rssmention repository (`../../lib` from here; `@lib/*` in `tsconfig.json` and `jest.config.js`):
`postviewer` (post rendering and sanitizing with DOMPurify, Markdown, the safe HTML renderer for
comments), `socialspec` (icons) and `follow` (the follow dialog).

## Not done yet

- Live updates: the page shows the feeds as they were when it was loaded (rssmention's WebSub hub is for
  feed readers, not browsers).
- Comments for feeds hosted elsewhere (rssmention's `feedComments`) have no forum host and so no page;
  the comment tree (`comments.ts`) would render them, mentions included.
- Search engines see the page only after running the script.
