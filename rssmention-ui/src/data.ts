// Loads what the forum shows: /.well-known/host-meta.json of the forum's own origin (its properties,
// boards and pages), the boards' JSON Feeds (on rssmention's host, read with CORS), the JSON Feed archives
// on demand, and the optional /rssmention-ui-config.json.
import { parseJsonFeed, str, type JsonFeed } from './jsonfeed';
import { isName } from './router';

const NS = 'https://bigwide.net/ns/';
/** PUPS Feeds: a feed of the site. On a rssmention forum, the posts feed of a group: a board. */
export const FEED_REL = NS + 'feed';
/** Site Profiles pages: Markdown files shown as pages, in the order of the links. */
export const PAGES_REL = NS + 'pages';
/** Their rel before Site Profiles renamed it: still read, for a transition period. */
export const LEGACY_PAGES_REL = NS + 'webpup-pages';
/** A page that is only linked (e.g. an imprint, from the footer): not in the navigation. */
export const HIDDEN_PROP = NS + 'webpup-hidden';
/** The forum's home page: shown above the boards on the start page, not as a page of its own. */
export const HOMEPAGE_PROP = NS + 'webpup-homepage';
/** Site Profiles links, shown in the header below the summary: web pages, and the profiles of other domains. */
export const WEB_LINK_REL = NS + 'web-link';
export const PROFILE_LINK_REL = NS + 'profile-link';

/** The host-meta.json properties rssmention-ui uses (PUPS, Site properties). */
export interface SiteProps {
    name?: string;
    title?: string;
    summary?: string;
    avatar?: string;
    banner?: string;
    themeColor?: string;
    language?: string;
    /** URL of a Markdown file shown at the bottom of every page (https://bigwide.net/ns/webpup-footer). */
    footer?: string;
}

/** rssmention-ui-config.json. embeds: 'on' shows embedded videos and posts at once, 'consent' after
 *  the visitor allowed the service, 'off' never. themeSelector ("theme-selector"): the row of themes
 *  to try at the bottom of the page; on while there is no config file, so a new forum shows it. */
export interface Config {
    embeds: 'on' | 'consent' | 'off';
    themeSelector: boolean;
}

export interface MarkdownFile {
    url: string;
    markdown: string;
}

export interface SitePage extends MarkdownFile {
    /** Its name in URLs (router isName). */
    name: string;
    title: string;
    /** Not in the navigation: only reachable by links. */
    hidden: boolean;
}

/** JSON Feed archives of a feed file: the URL of archive n is template with {number} = n, padded to six
 *  digits. Without a template, only the newest archive's URL is known (and next_url leads further). */
export interface Archives {
    newest: number;
    newestUrl: string;
    template?: string;
    size: number;
}

export interface Board {
    /** Its name in URLs. */
    name: string;
    /** The JSON Feed (from host-meta.json). */
    url: string;
    /** The same feed as RSS, if known (rssUrlOf). */
    rssUrl?: string;
    title: string;
    /** Undefined if the feed can't be loaded. */
    json?: JsonFeed;
    archives?: Archives;
}

/** A Site Profiles link. A web link's text is its label, else its URL; a profile link's text is its domain, with
 *  the label in front of it. */
export interface SiteLink {
    kind: 'web' | 'profile';
    url: string;
    /** web: the URL as text; profile: the domain. */
    text: string;
    label?: string;
}

export interface Site {
    origin: string;
    /** The forum's host name (without a port): also its @handle. */
    host: string;
    config: Config;
    props: SiteProps;
    /** In the order of host-meta.json. */
    boards: Board[];
    /** In the order of host-meta.json, without the home page. */
    pages: SitePage[];
    homepage?: MarkdownFile;
    footer?: MarkdownFile;
    /** Site Profiles web and profile links, in the order of host-meta.json. */
    links: SiteLink[];
}

interface HostMetaLink {
    rel?: string;
    type?: string;
    href?: string;
    titles?: Record<string, unknown>;
    properties?: Record<string, unknown>;
}

interface HostMeta {
    links?: HostMetaLink[];
    properties?: Record<string, unknown>;
}

/** The text of a file; undefined if it doesn't exist or can't be read. */
export async function getText(url: string, accept: string): Promise<string | undefined> {
    try {
        const res = await fetch(url, {headers: {Accept: accept}, credentials: 'omit', cache: 'no-cache'});
        if (res.ok)
            return await res.text();
        if (res.status != 404 && res.status != 410)
            console.warn(`rssmention-ui: ${url}: HTTP ${res.status}`);
    } catch (e) {
        console.warn(`rssmention-ui: ${url}:`, e);
    }
    return undefined;
}

export const FEED_ACCEPT = 'application/feed+json, application/json';
const MD_ACCEPT = 'text/markdown, text/plain;q=0.9';

/** An absolute http(s) URL, resolved against `base`; undefined for anything else. */
export function httpUrl(url: unknown, base: string): string | undefined {
    if (typeof url != 'string' || !url.trim())
        return undefined;
    try {
        const u = new URL(url.trim(), base);
        return u.protocol == 'https:' || u.protocol == 'http:' ? u.href : undefined;
    } catch {
        return undefined;
    }
}

/** An http(s) URL of this origin, without its #fragment; undefined for anything else. */
function ownUrl(url: unknown, origin: string): string | undefined {
    const u = httpUrl(url, origin);
    return u && new URL(u).origin == origin ? u.replace(/#.*$/, '') : undefined;
}

const props = (o: unknown): Record<string, unknown> => o && typeof o == 'object' ? o as Record<string, unknown> : {};

function propsOf(hm: HostMeta | undefined, origin: string): SiteProps {
    const p = props(hm?.properties);
    const get = (key: string) => str(p[NS + key]);
    return {
        name: get('name'),
        title: get('title'),
        summary: get('summary'),
        avatar: httpUrl(get('avatar'), origin),
        banner: httpUrl(get('banner'), origin),
        themeColor: get('theme-color'),
        language: get('language'),
        footer: ownUrl(get('webpup-footer'), origin),
    };
}

export function configOf(text: string | undefined): Config {
    let json: any;
    try {
        json = text != undefined ? JSON.parse(text) : undefined;
    } catch {
        console.warn('rssmention-ui: rssmention-ui-config.json is not valid JSON');
    }
    return {
        embeds: ['on', 'consent', 'off'].includes(json?.embeds) ? json.embeds : 'on',
        themeSelector: text == undefined || json?.['theme-selector'] == true,
    };
}

/** A link's title (RFC 6415 titles): the site's language, else "default", else any. */
function linkTitle(link: HostMetaLink, language?: string): string | undefined {
    const titles = props(link.titles);
    return str(language && titles[language]) ?? str(titles.default) ?? Object.values(titles).map(str).find(Boolean);
}

/** A name for URLs: lowercase letters, digits and '-'. */
export const slug = (s: string) =>
    s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '');

/** A board's name in URLs: the group of a rssmention posts feed (/groups/<group>/posts.json), else the
 *  feed's file or directory name. */
export function boardNameOf(url: string): string {
    let path: string[];
    try {
        path = new URL(url).pathname.split('/').filter(Boolean).map(s => decodeURIComponent(s));
    } catch {
        return 'board';
    }
    const groups = path.lastIndexOf('groups');
    const file = path[path.length - 1]?.replace(/\.(json|xml|rss|atom)$/i, '');
    const candidate = groups >= 0 && path[groups + 1] ? path[groups + 1]
        : file && !/^(posts|feed|index|rss|atom)$/i.test(file) ? file : path[path.length - 2] ?? file ?? '';
    return slug(candidate) || 'board';
}

/** The RSS version of a board's JSON Feed: rssmention serves every posts feed in both formats
 *  (/groups/<group>/posts.json and posts.xml). Undefined for other feeds. */
export function rssUrlOf(url: string): string | undefined {
    try {
        const u = new URL(url);
        if (!/\/groups\/[^/]+\/posts\.json$/.test(u.pathname))
            return undefined;
        u.pathname = u.pathname.replace(/\.json$/, '.xml');
        return u.href;
    } catch {
        return undefined;
    }
}

/** Unique names: a second "rss" is "rss-2". */
function uniqueName(base: string, names: Set<string>): string {
    let name = isName(base) ? base : 'board';
    for (let n = 2; names.has(name); n++)
        name = `${base.slice(0, 60)}-${n}`;
    names.add(name);
    return name;
}

const ARCHIVE_NUMBER = '{number}';

/** The archives of a feed file with JSON Feed Archives _archive (archive_url, archive_template, archive_size). */
export function archivesOf(json: JsonFeed, base: string): Archives | undefined {
    const a = props(json._archive);
    const newestUrl = httpUrl(a.archive_url, base);
    if (!newestUrl)
        return undefined;
    const template = httpUrl(a.archive_template, base)?.replace(/%7Bnumber%7D/gi, ARCHIVE_NUMBER);
    const size = Number.isInteger(a.archive_size) && (a.archive_size as number) > 0 ? a.archive_size as number : 20;
    if (template && template.split(ARCHIVE_NUMBER).length == 2) {
        const [before, after] = template.split(ARCHIVE_NUMBER);
        const m = newestUrl.startsWith(before) && newestUrl.endsWith(after) ? /^\d{6,}$/.exec(newestUrl.slice(before.length, newestUrl.length - after.length)) : undefined;
        if (m)
            return {newest: Number(m[0]), newestUrl, template, size};
    }
    // No usable template: only the newest archive (number unknown, shown as page 0 of a one-page history).
    return {newest: 0, newestUrl, size};
}

/** The URL of archive `n`, if it can be computed. */
export function archiveUrl(archives: Archives, n: number): string | undefined {
    if (n == archives.newest)
        return archives.newestUrl;
    return archives.template && n >= 0 && n < archives.newest ? archives.template.replace(ARCHIVE_NUMBER, String(n).padStart(6, '0')) : undefined;
}

const feedCache = new Map<string, Promise<JsonFeed | undefined>>();

/** A JSON Feed, loaded once per page view; undefined if it doesn't exist or isn't one. */
export function loadFeed(url: string): Promise<JsonFeed | undefined> {
    let p = feedCache.get(url);
    if (!p) {
        p = getText(url, FEED_ACCEPT).then(t => {
            const json = t ? parseJsonFeed(t) : undefined;
            if (t && !json)
                console.warn(`rssmention-ui: ${url} is not a JSON Feed`);
            return json;
        });
        feedCache.set(url, p);
    }
    return p;
}

/** Forgets the cached feeds, e.g. to see new comments. */
export const clearFeedCache = () => feedCache.clear();

/** Archive `n` of a board; undefined if it doesn't exist. */
export function loadArchive(board: Board, n: number): Promise<JsonFeed | undefined> {
    const url = board.archives && archiveUrl(board.archives, n);
    return url ? loadFeed(url) : Promise.resolve(undefined);
}

/** A feed that visitors can read: Restricted Feeds `public` (no access property) or `optional`. `restricted`,
 *  `personal` and unknown levels, e.g. the moderation queues, need an identity token that a browser hasn't. */
const readable = (link: HostMetaLink) => [undefined, 'public', 'optional'].includes(link.properties?.[NS + 'access'] as string | undefined);

/** The boards: the links with rel https://bigwide.net/ns/feed to JSON Feeds that visitors can read, on any
 *  host. RSS feeds (a type other than JSON) are left out. */
export function boardLinks(hm: HostMeta | undefined, origin: string, language?: string): {name: string, url: string, title?: string}[] {
    const names = new Set<string>();
    const urls = new Set<string>();
    const boards: {name: string, url: string, title?: string}[] = [];
    for (const link of Array.isArray(hm?.links) ? hm!.links : []) {
        if (link?.rel != FEED_REL || link.type && !/json/i.test(link.type) || !readable(link))
            continue;
        const url = httpUrl(link.href, origin)?.replace(/#.*$/, '');
        if (!url || urls.has(url))
            continue;
        urls.add(url);
        boards.push({name: uniqueName(boardNameOf(url), names), url, title: linkTitle(link, language)});
    }
    return boards;
}

/** The Site Profiles links, in their order: web links to http(s) URLs, profile links to domains (the origin
 *  https://<domain>/, where the profile is, as rssmention-ui has no profile view of its own). Each URL and each
 *  domain once. */
export function siteLinks(hm: HostMeta | undefined, language?: string): SiteLink[] {
    const seen = new Set<string>();
    const links: SiteLink[] = [];
    for (const link of Array.isArray(hm?.links) ? hm!.links : []) {
        const kind = link?.rel == WEB_LINK_REL ? 'web' : link?.rel == PROFILE_LINK_REL ? 'profile' : undefined;
        const url = kind && httpUrl(link.href, 'https://invalid/');
        if (!url || !/^https?:\/\//i.test(String(link.href).trim()))
            continue;
        const u = new URL(url);
        if (kind == 'profile' && (u.protocol != 'https:' || u.port || u.username || u.pathname != '/' || u.search || u.hash))
            continue;
        const key = kind + ' ' + (kind == 'web' ? u.href : u.hostname);
        if (seen.has(key))
            continue;
        seen.add(key);
        const label = linkTitle(link, language);
        links.push(kind == 'web' ? {kind, url: u.href, text: label ?? u.href} : {kind, url: u.origin + '/', text: u.hostname, ...label && {label}});
    }
    return links;
}

/** "rules" for .../rules.md: the page's name in URLs. */
const nameOfPage = (url: string) => slug(decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '').replace(/\.(md|markdown|txt)$/i, '')) || 'page';

/** The pages registered in host-meta.json, loaded; the one with HOMEPAGE_PROP is the home page. */
async function loadPages(hm: HostMeta | undefined, origin: string, language?: string): Promise<{pages: SitePage[], homepage?: MarkdownFile}> {
    const urls = new Set<string>();
    const found = (Array.isArray(hm?.links) ? hm!.links : []).filter(l => l?.rel == PAGES_REL || l?.rel == LEGACY_PAGES_REL)
        .map(link => ({link, url: ownUrl(link.href, origin)}))
        .filter((p): p is {link: HostMetaLink, url: string} => !!p.url && !urls.has(p.url) && !!urls.add(p.url));
    const texts = await Promise.all(found.map(p => getText(p.url, MD_ACCEPT)));
    const names = new Set<string>();
    const pages: SitePage[] = [];
    let homepage: MarkdownFile | undefined;
    found.forEach(({link, url}, i) => {
        const markdown = texts[i];
        if (markdown == undefined)
            return;
        const flag = (key: string) => String(props(link.properties)[key] ?? '').trim().toLowerCase() == 'true';
        if (flag(HOMEPAGE_PROP) && !homepage) {
            homepage = {url, markdown};
            return;
        }
        const heading = /^#{1,6}[ \t]+(.+?)[ \t#]*$/m.exec(markdown)?.[1]?.replace(/[*_`]/g, '').trim();
        const base = nameOfPage(url);
        pages.push({name: uniqueName(base, names), url, markdown, hidden: flag(HIDDEN_PROP),
            title: linkTitle(link, language) || heading || base.replace(/-/g, ' ').replace(/^./, c => c.toUpperCase())});
    });
    return {pages, homepage};
}

function parseJson<T>(text: string | undefined): T | undefined {
    try {
        return text ? JSON.parse(text) : undefined;
    } catch {
        return undefined;
    }
}

/** Loads everything but the archives and comments, in parallel. */
export async function loadSite(origin = location.origin): Promise<Site> {
    const [hostMetaText, configText] = await Promise.all([
        getText(`${origin}/.well-known/host-meta.json`, 'application/json'),
        getText(`${origin}/rssmention-ui-config.json`, 'application/json'),
    ]);
    const hostMeta = parseJson<HostMeta>(hostMetaText);
    const siteProps = propsOf(hostMeta, origin);
    const [{pages, homepage}, footerText, boards] = await Promise.all([
        loadPages(hostMeta, origin, siteProps.language),
        siteProps.footer ? getText(siteProps.footer, MD_ACCEPT) : Promise.resolve(undefined),
        Promise.all(boardLinks(hostMeta, origin, siteProps.language).map(async ({name, url, title}): Promise<Board> => {
            const json = await loadFeed(url);
            return {name, url, rssUrl: rssUrlOf(url), json, title: title ?? str(json?.title) ?? name, archives: json && archivesOf(json, url)};
        })),
    ]);
    return {
        origin,
        host: new URL(origin).hostname,
        config: configOf(configText),
        props: siteProps,
        boards,
        pages,
        homepage,
        footer: siteProps.footer && footerText != undefined ? {url: siteProps.footer, markdown: footerText} : undefined,
        links: siteLinks(hostMeta, siteProps.language),
    };
}

export const boardOf = (site: Site, name: string) => site.boards.find(b => b.name == name);
