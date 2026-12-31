// The forums (config.forums): groups as the boards of a site, each forum on a host of its own. The request's
// host picks the forum. /.well-known/host-meta.json describes it with the site properties of Site Profiles (profile
// type `forum`) and lists its boards (Site Profiles feed links): the feeds of its groups and feeds on other servers, so
// that clients find all of them from the domain alone. Optionally, /index.md is its home page, /icon.<ext> its avatar,
// /banner.<ext> its banner and /.well-known/about.md its profile, and Site Profiles links name the web pages and
// profiles it wants visitors to find. With config.ui, the host also serves the web interface, rssmention-ui, at / and
// /p/*.
import { ForumConfig, forumHost, getConfig, ImageFile, SpaceConfig, UiConfig } from '../lib/config';
import { NotFoundError } from '../lib/exceptions';
import { LogContext } from '../lib/log';
import { IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { combinedQueueUrl, postsFeedUrl, queueUrl } from '../lib/urls';
import { getSpace } from './mention';

export const NS = 'https://bigwide.net/ns/';
export const FEED_REL = NS + 'feed';
// The site's pages (Site Profiles; formerly webpup-pages).
export const PAGES_REL = NS + 'pages';
// The places the site wants its visitors to find (Site Profiles "Links"): web pages and the profiles of other domains.
export const WEB_LINK_REL = NS + 'web-link';
export const PROFILE_LINK_REL = NS + 'profile-link';
// The backup files that lead readers to the site's new domain, should it lose this one (Site Profiles).
export const BACKUP_REL = NS + 'backup';
export const HOMEPAGE_PROP = NS + 'webpup-homepage';
export const ACCESS_PROP = NS + 'access';
// What kind of site the host is (Site Profiles "Profile types"): a forum's is `forum`.
export const PROFILE_TYPE_PROP = NS + 'profile-type';
// Who may post to a feed, and how (Feed Submissions "Announcing in host-meta.json").
const POSTING_PROP = NS + 'posting';
const POSTING_VIA_PROP = NS + 'posting-via';

// The files change only with the config, i.e. on a restart.
const CACHE_CONTROL = 'public, max-age=300';
// The answers depend on the host they were asked for: a shared cache must not give one host's to another.
const VARY = 'Host, X-Forwarded-Host';

const first = (value: string | undefined) => value?.split(',')[0].trim() || undefined;

/**
 * The host the request was sent to, lower-case, without port. Behind Cloudflare (a CF-Ray header), the Host
 * header: Cloudflare passes on the visitor's, while X-Forwarded-Host may come from the visitor (and would put
 * one forum's files into Cloudflare's cache under another's URL). Otherwise X-Forwarded-Host, as other reverse
 * proxies set it, else Host.
 */
export function requestHost(headers: Record<string, string>): string | undefined {
    const raw = headers['cf-ray'] ? headers.host : first(headers['x-forwarded-host']) ?? headers.host;
    const host = raw?.trim().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return host ? forumHost(host) : undefined;
}

/** The scheme and host the request was sent to, e.g. https://forum.example.com: the scheme from Cloudflare's
 *  CF-Visitor, else X-Forwarded-Proto, else the connection's. */
function requestOrigin(event: IncomingHttpRequest, host: string): string {
    let scheme: string | undefined;
    try {
        scheme = JSON.parse(event.headers['cf-visitor'] ?? '{}').scheme;
    } catch { }
    scheme ||= first(event.headers['x-forwarded-proto']) || event.protocol || 'https';
    // A port only for direct requests (local testing): behind a proxy, the visitor's port isn't known.
    const direct = !event.headers['cf-ray'] && !event.headers['x-forwarded-host'] && !event.headers['x-forwarded-proto'];
    const port = direct && event.headers.host?.match(/:(\d+)$/)?.[1];
    return `${scheme == 'http' ? 'http' : 'https'}://${host}${port ? ':' + port : ''}`;
}

/** The forum of the request's host, else the '*' forum. */
export function forumOf(host: string | undefined): ForumConfig | undefined {
    const { forums } = getConfig();
    return forums.find(f => f.host == host) ?? forums.find(f => f.host == '*');
}

function getForum(event: IncomingHttpRequest): { forum: ForumConfig, origin: string } {
    const host = requestHost(event.headers);
    const forum = forumOf(host);
    if (!forum || !host) throw new NotFoundError('No forum on this host');
    return { forum, origin: requestOrigin(event, host) };
}

// Served files are data, never pages that run script with this origin (e.g. an SVG avatar opened directly).
function setFileHeaders(event: IncomingHttpRequest) {
    event.responseHeaders = {
        ...event.responseHeaders,
        'Cache-Control': CACHE_CONTROL, Vary: VARY,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
    };
}

/** The forum's host-meta.json; `origin` is where its files are (its host). It lists its boards in their order:
 *  the groups' posts feeds, with who may post (Feed Submissions `posting`), and feeds on other servers; then, as
 *  Restricted Feeds `restricted` feeds, the groups' moderation queues and the combined queue. */
export function hostMeta(forum: ForumConfig, origin: string) {
    const config = getConfig();
    const properties: Record<string, string> = { [PROFILE_TYPE_PROP]: 'forum', [NS + 'title']: forum.name };
    if (forum.description) properties[NS + 'summary'] = forum.description;
    if (forum.avatar) properties[NS + 'avatar'] = `${origin}/icon.${forum.avatar.ext}`;
    if (forum.banner) properties[NS + 'banner'] = `${origin}/banner.${forum.banner.ext}`;
    const groups = forum.groups.map(id => config.groups[id]);
    // A group's title on the forum: the shorter one of its board, else its name.
    const titleOf = (group: SpaceConfig) => forum.boards.find(b => 'group' in b && b.group == group.id)?.title ?? group.name;
    const feed = (href: string, title: string, props?: Record<string, string>, type = 'application/feed+json') =>
        ({ rel: FEED_REL, type, href, titles: { default: title }, ...props && { properties: props } });
    // Who may post, by submissions: everybody, or only some (for groups: their moderators, Feed Submissions
    // restricted).
    const postingProps = (posting?: 'open' | 'restricted') => posting && { [POSTING_PROP]: posting, [POSTING_VIA_PROP]: 'feed-submissions' };
    const posting = (group: SpaceConfig) => group.acceptPosts ? group.posts.restricted ? 'restricted' : 'open' : undefined;
    const links: object[] = forum.boards.map(board => {
        if ('url' in board) return feed(board.url, board.title, postingProps(board.posting), board.type);
        const group = config.groups[board.group];
        return feed(postsFeedUrl(config, group, 'json'), titleOf(group), postingProps(posting(group)));
    });
    // The moderation queues, for moderators only (Restricted Feeds `restricted`): each group's, and the combined one.
    const restricted = { [ACCESS_PROP]: 'restricted' };
    links.push(...groups.map(group => feed(queueUrl(config, group), `${titleOf(group)}: moderation queue`, restricted)),
        feed(combinedQueueUrl(config), 'All moderation queues', restricted));
    if (forum.homepage)
        links.push({ rel: PAGES_REL, type: 'text/markdown', href: `${origin}/index.md`, properties: { [HOMEPAGE_PROP]: 'true' } });
    links.push(...forum.links.map(({ kind, href, title }) =>
        ({ rel: kind == 'web' ? WEB_LINK_REL : PROFILE_LINK_REL, href, ...title && { titles: { default: title } } })),
        ...forum.backups.map(href => ({ rel: BACKUP_REL, type: 'application/json', href })));
    return { properties, links };
}

export async function hostMetaHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { forum, origin } = getForum(event);
    const body = hostMeta(forum, origin);
    event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': CACHE_CONTROL, Vary: VARY };
    return body;
}

// GET /.well-known/about.md: the forum's profile (AboutSpec, PUPS), if configured.
export async function forumAboutHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { about } = getForum(event).forum;
    if (about === undefined) throw new NotFoundError('The forum has no about.md');
    setFileHeaders(event);
    return new RawResponse(about, 'text/markdown; charset=utf-8');
}

export async function forumHomepageHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { homepage } = getForum(event).forum;
    if (homepage === undefined) throw new NotFoundError('The forum has no home page');
    setFileHeaders(event);
    return new RawResponse(homepage, 'text/markdown; charset=utf-8');
}

// An image of the config (`file`) for `ext`, the extension in the request.
function imageResponse(event: IncomingHttpRequest, file: ImageFile | undefined): RawResponse {
    if (!file || event.pathParameters.ext != file.ext) throw new NotFoundError('Not found');
    setFileHeaders(event);
    return new RawResponse(file.data, file.contentType);
}

export async function forumIconHandler(_log: LogContext, event: IncomingHttpRequest) {
    return imageResponse(event, getForum(event).forum.avatar);
}

export async function forumBannerHandler(_log: LogContext, event: IncomingHttpRequest) {
    return imageResponse(event, getForum(event).forum.banner);
}

// GET /groups/:group/tos.<ext>, /comments/:feed/tos.<ext>: the terms of service, if the config names a file.
export async function tosHandler(_log: LogContext, event: IncomingHttpRequest) {
    return imageResponse(event, getSpace(event).tosFile);
}

// GET /groups/:group/icon.<ext>: the icon of the group's feeds (config `icon`).
export async function groupIconHandler(_log: LogContext, event: IncomingHttpRequest) {
    const space = getSpace(event);
    return imageResponse(event, space.type == 'group' ? space.icon : undefined);
}

// ---- The web interface (config.ui): rssmention-ui on every forum's host ----

// What the interface reads at /rssmention-ui-config.json: no theme selector (the theme is the forum's).
const UI_SETTINGS = JSON.stringify({ 'theme-selector': false });

function getUi(event: IncomingHttpRequest) {
    const { ui } = getConfig();
    if (!ui) throw new NotFoundError('Not found');
    return { ui, forum: getForum(event).forum };
}

/** The page: /index.html and /p/* (the interface's URLs) serve its index.html. */
export async function forumPageHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { ui } = getUi(event);
    event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' };
    return new RawResponse(ui.indexHtml, 'text/html; charset=utf-8');
}

/** /: the interface's page, on a forum's host. Otherwise it only says that rssmention runs. */
export async function rootHandler(log: LogContext, event: IncomingHttpRequest) {
    return getConfig().ui && forumOf(requestHost(event.headers)) ? forumPageHandler(log, event) : new RawResponse('rssmention running', 'text/html; charset=utf-8');
}

const UI_ASSETS: Record<string, { type: string, body: (ui: UiConfig, forum: ForumConfig) => string | Buffer }> = {
    'rssmention-ui.js': { type: 'text/javascript; charset=utf-8', body: ui => ui.script },
    'rssmention-ui.css': { type: 'text/css; charset=utf-8', body: ui => ui.style },
    'theme.css': { type: 'text/css; charset=utf-8', body: (_ui, forum) => forum.theme ?? '' },
    'rssmention-ui-config.json': { type: 'application/json; charset=utf-8', body: () => UI_SETTINGS },
};

export const UI_ASSET_FILES = Object.keys(UI_ASSETS);

/** The interface's script and styles, the forum's theme, and the interface's settings: /<file>. */
export const forumUiAssetHandler = (file: string) => async (_log: LogContext, event: IncomingHttpRequest) => {
    const { ui, forum } = getUi(event);
    const asset = UI_ASSETS[file];
    event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': CACHE_CONTROL, Vary: VARY, 'X-Content-Type-Options': 'nosniff' };
    return new RawResponse(asset.body(ui, forum), asset.type);
};
