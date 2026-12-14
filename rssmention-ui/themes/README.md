# rssmention-ui themes

A theme is a `theme.css` that replaces the empty one next to `index.html`. Copy one of these files over
`/theme.css`, or write your own (rssmention serves a theme per forum, see the main README). rssmention-ui
loads it after `rssmention-ui.css`, so it can override any rule; most themes only set the `--fb-*` tokens
listed at the top of `src/rssmention-ui.css`.

| Theme | |
| --- | --- |
| `paper.css` | Warm paper and serif type, rules instead of boxes |
| `slate.css` | Always dark, cool grays and a muted blue |
| `compact.css` | Dense rows and small type, for busy boards (light and dark) |
| `classic.css` | A traditional bulletin board: header bars, boxed posts, table-like lists |
| `sidebar.css` | On wide screens, the forum and its boards in a column on the left |
| `contrast.css` | Black and white (white on black in dark mode), underlined links, strong focus rings |

- **Tokens on `:root:root`.** The default dark mode sets the tokens on `:root:not([data-theme="light"])`;
  the doubled `:root` gives a theme the same specificity, and coming later, it wins. A theme with its own
  dark variant puts it in `@media (prefers-color-scheme: dark) { :root:root:not([data-theme="light"]) { … } }`.
- **Classes.** `fb-*` for the page (`fb-threads`/`fb-thread` for the thread list, `fb-post` for the post,
  `fb-comments`/`fb-comment`/`fb-replies` for the comment tree), `post*` and `commentBody` from
  postviewer, `fd-*` for the follow dialog.
- **Theme color.** A theme color in `host-meta.json` (`https://bigwide.net/ns/theme-color`) is ignored as
  soon as `theme.css` has any rules.
- **Theme selector.** `themes.json` lists the themes in the selector's order. The build copies them with
  their thumbnails (`thumbs/<id>.jpg`, plus `default.jpg` for the default look) to
  `dist/rssmention-themes/`. `node scripts/make-thumbnails.mjs` makes the thumbnails from the example
  forum (after `npm run build`).
