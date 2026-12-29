// The forum's URLs and navigation. Two URL styles, for the two kinds of servers rssmention-ui runs on:
//
//   pretty (the server rewrites /p/* to /index.html)   query (a plain static server)
//   /                                                  /index.html (or / if the server maps it)
//   /p/board/rss                                       /index.html?show=board&board=rss
//   /p/board/rss/archive/3                             /index.html?show=board&board=rss&archive=3
//   /p/board/rss/post/Ab3dE5gH1k                       /index.html?show=post&board=rss&post=Ab3dE5gH1k
//   /p/board/rss/archive/3/post/Ab3dE5gH1k             /index.html?show=post&board=rss&post=Ab3dE5gH1k&archive=3
//   /p/page/rules                                      /index.html?show=page&name=rules
//
// A board is a feed registered in host-meta.json, named after its URL (data.ts boardNameOf). Archive
// pages are numbered like the JSON Feed archives (posts.000003.json is page 3), so their URLs never
// change. A post page names the archive that holds the post, if it isn't in the feed file. A comment
// is its post's page + #<comment id>. Both styles are always understood; links use the style the
// server supports (detectUrlStyle). rssmention itself rewrites /p/*.
//
// Navigation works like a client-side router: clicks on links to pages of the forum change the URL
// with pushState and render the page without loading it again.

/** A page of the forum. */
export type Route =
    | {page: 'home'}
    | {page: 'board', board: string, archive?: number}
    | {page: 'post', board: string, post: string, archive?: number}
    | {page: 'page', name: string}
    | {page: 'notfound'};

export interface UrlStyle {
    /** The server rewrites /p/* to /index.html. */
    pretty: boolean;
    /** The server serves index.html at /. */
    root: boolean;
}

/** Board and page names: lowercase letters, digits and '-', not at the start or end. */
export const isName = (s: string | null | undefined): s is string => !!s && /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(s);

/** Post ids are opaque: anything printable of up to 512 characters. */
export const isPostId = (s: string | null | undefined): s is string => !!s && s.length <= 512 && !/[\u0000-\u001f\u007f]/.test(s);

const archiveNumber = (s: string | null | undefined) => s && /^\d{1,9}$/.test(s) ? Number(s) : undefined;

function decode(s: string): string | undefined {
    try {
        return decodeURIComponent(s);
    } catch {
        return undefined;
    }
}

/** The page of a path and query string, in either URL style. */
export function parseRoute(pathname: string, search: string): Route {
    const notFound: Route = {page: 'notfound'};
    if (pathname.startsWith('/p/')) {
        const parts = pathname.slice(3).split('/').filter(Boolean).map(decode);
        if (parts.some(p => p == undefined))
            return notFound;
        const [first, name, ...rest] = parts as string[];
        if (!first)
            return {page: 'home'};
        if (first == 'page')
            return isName(name) && !rest.length ? {page: 'page', name} : notFound;
        if (first != 'board' || !isName(name))
            return notFound;
        let archive: number | undefined;
        if (rest[0] == 'archive') {
            archive = archiveNumber(rest[1]);
            if (archive == undefined)
                return notFound;
            rest.splice(0, 2);
        }
        if (!rest.length)
            return {page: 'board', board: name, archive};
        return rest[0] == 'post' && rest.length == 2 && isPostId(rest[1]) ? {page: 'post', board: name, post: rest[1], archive} : notFound;
    }
    if (pathname != '/' && pathname != '/index.html')
        return notFound;
    const q = new URLSearchParams(search);
    const show = q.get('show');
    if (!show)
        return {page: 'home'};
    if (show == 'page') {
        const name = q.get('name');
        return isName(name) ? {page: 'page', name} : notFound;
    }
    const board = q.get('board');
    if (show != 'board' && show != 'post' || !isName(board))
        return notFound;
    const archive = q.has('archive') ? archiveNumber(q.get('archive')) : undefined;
    if (q.has('archive') && archive == undefined)
        return notFound;
    if (show == 'board')
        return {page: 'board', board, archive};
    const post = q.get('post');
    return isPostId(post) ? {page: 'post', board, post, archive} : notFound;
}

/** A post id in a path segment or query value: encoded as little as possible, so it stays readable. */
const encodeId = (id: string) => encodeURIComponent(id).replace(/%3A/g, ':').replace(/%40/g, '@');

/** The URL of a page (path and query, plus `#hash` if given). */
export function formatRoute(route: Route, style: UrlStyle, hash = ''): string {
    const home = style.root ? '/' : '/index.html';
    const fragment = hash && (hash.startsWith('#') ? hash : '#' + hash);
    switch (route.page) {
        case 'notfound':
        case 'home':
            return home + fragment;
        case 'page':
            return (style.pretty ? `/p/page/${route.name}` : `${home}?show=page&name=${route.name}`) + fragment;
        case 'board':
        case 'post': {
            const {board, archive} = route;
            const post = route.page == 'post' ? route.post : undefined;
            if (style.pretty)
                return `/p/board/${board}${archive != undefined ? `/archive/${archive}` : ''}${post != undefined ? `/post/${encodeId(post)}` : ''}${fragment}`;
            return `${home}?show=${route.page}&board=${board}${post != undefined ? `&post=${encodeId(post)}` : ''}${archive != undefined ? `&archive=${archive}` : ''}${fragment}`;
        }
    }
}

/** Whether a same-origin path belongs to the forum (and is handled without loading the page). */
export const isSitePath = (pathname: string) => pathname == '/' || pathname == '/index.html' || pathname.startsWith('/p/');

/* ---------- Detecting the URL style ---------- */

export const STYLE_KEY = 'rssmention-ui.urlStyle';
export const STYLE_MAX_AGE = 7 * 24 * 3600 * 1000;
/** index.html says that it is rssmention-ui's: <meta name="generator" content="rssmention-ui">. */
const MARKER = /<meta\s+name=["']?generator["']?\s+content=["']?rssmention-ui/i;

interface StoredStyle extends UrlStyle {
    until: number;
}

function readStored(): StoredStyle | undefined {
    try {
        const s = JSON.parse(localStorage.getItem(STYLE_KEY) ?? 'null');
        return s && typeof s.pretty == 'boolean' && typeof s.root == 'boolean' && s.until > Date.now() ? s : undefined;
    } catch {
        return undefined;
    }
}

function store(style: UrlStyle): void {
    try {
        localStorage.setItem(STYLE_KEY, JSON.stringify({...style, until: Date.now() + STYLE_MAX_AGE}));
    } catch { /* not remembered: probed again next time */ }
}

/** Whether `path` serves rssmention-ui's index.html. Undefined if the request failed (offline...). */
async function servesIndex(path: string, fetchFn: typeof fetch): Promise<boolean | undefined> {
    try {
        const res = await fetchFn(path, {cache: 'no-store', credentials: 'omit'});
        return res.ok && MARKER.test(await res.text());
    } catch {
        return undefined;
    }
}

/** Which URLs the server supports: whether it rewrites /p/* to /index.html (probed with
 *  /p/rssmention-ui-probe) and serves index.html at /. A page loaded from such a URL answers it
 *  without a request. The result is kept in localStorage for 7 days. */
export async function detectUrlStyle(pathname: string, fetchFn: typeof fetch = fetch): Promise<UrlStyle> {
    const known = {pretty: pathname.startsWith('/p/'), root: pathname == '/'};
    const stored = readStored();
    if (stored) {
        const style = {pretty: stored.pretty || known.pretty, root: stored.root || known.root};
        if (style.pretty != stored.pretty || style.root != stored.root)
            store(style);
        return style;
    }
    const [pretty, root] = await Promise.all([
        known.pretty || servesIndex('/p/rssmention-ui-probe', fetchFn),
        known.root || servesIndex('/', fetchFn),
    ]);
    const style = {pretty: !!pretty, root: !!root};
    if (pretty != undefined && root != undefined)
        store(style);
    return style;
}

/* ---------- Navigation ---------- */

/** `keepScroll`: the link asked to keep the scroll position (data-keep-scroll, the tabs). */
export type RenderFn = (route: Route, hash: string, how: 'load' | 'push' | 'pop', keepScroll: boolean) => void;

let style: UrlStyle = {pretty: false, root: false};
let renderPage: RenderFn | undefined;

/** The URL of a page in the server's style. */
export const href = (route: Route, hash = '') => formatRoute(route, style, hash);

const currentPath = () => location.pathname + location.search + location.hash;

function show(how: 'load' | 'push' | 'pop', keepScroll = false): void {
    const route = parseRoute(location.pathname, location.search);
    // One address per page: switch to the server's URL style, keep the comment (#id).
    const canonical = formatRoute(route, style, location.hash);
    if (route.page != 'notfound' && canonical != currentPath())
        history.replaceState(history.state, '', canonical);
    renderPage?.(route, location.hash, how, keepScroll);
}

/** Goes to a page of the forum, without loading it again. Scrolls to the top, unless `keepScroll`. */
export function navigate(url: string, keepScroll = false): void {
    if (url == currentPath())
        return;
    history.replaceState({...history.state, scroll: scrollY}, '');
    history.pushState({}, '', url);
    show('push', keepScroll);
}

function onClick(e: MouseEvent): void {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
        return;
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a || a.hasAttribute('download') || a.target && a.target != '_self')
        return;
    const url = new URL(a.href, location.href);
    if (url.origin != location.origin || !isSitePath(url.pathname))
        return;
    // Another comment on the same page: the browser scrolls to it (and fires hashchange).
    if (url.pathname == location.pathname && url.search == location.search && url.hash)
        return;
    e.preventDefault();
    navigate(url.pathname + url.search + url.hash, a.hasAttribute('data-keep-scroll'));
}

/** Starts the router: renders the current page, then every page the visitor goes to. */
export function startRouter(urlStyle: UrlStyle, render: RenderFn): void {
    style = urlStyle;
    renderPage = render;
    history.scrollRestoration = 'manual';
    document.addEventListener('click', onClick);
    addEventListener('popstate', () => show('pop'));
    show('load');
}
