// The forums (config.forums): groups as the boards of a site, each forum on a host of its own. The request's
// host picks the forum. /.well-known/host-meta.json describes it with the site properties of RFC-6 and lists
// the feeds of its groups (RFC-7), so that clients find all of them from the domain alone. Optionally,
// /index.md is its home page and /icon.<ext> its avatar. With config.ui, the host also serves the web
// interface, feedboard-ui, at / and /p/*.
import { ForumConfig, forumHost, getConfig, ImageFile, SpaceConfig, UiConfig } from '../lib/config';
import { NotFoundError } from '../lib/exceptions';
import { LogContext } from '../lib/log';
import { IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { combinedQueueUrl, postsFeedUrl, queueUrl } from '../lib/urls';
import { getSpace } from './mention';

export const NS = 'https://bigwide.net/ns/';
export const FEED_REL = NS + 'feed';
export const PAGES_REL = NS + 'webpup-pages';
export const HOMEPAGE_PROP = NS + 'webpup-homepage';
export const ACCESS_PROP = NS + 'access';
// Who may post to a feed, and how (RFC-4 "Announcing in host-meta.json").
const POSTING_PROP = NS + 'posting';
const POSTING_VIA_PROP = NS + 'posting-via';

// The files change only with the config, i.e. on a restart.
const CACHE_CONTROL = 'public, max-age=300';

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
        'Cache-Control': CACHE_CONTROL,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
    };
}

/** The forum's host-meta.json; `origin` is where its files are (its host). It lists the groups' posts feeds,
 *  with who may post (RFC-4 `posting`), and, as RFC-10 `restricted` feeds, their moderation queues and the
 *  combined queue. */
export function hostMeta(forum: ForumConfig, origin: string) {
    const config = getConfig();
    const properties: Record<string, string> = { [NS + 'title']: forum.name };
    if (forum.description) properties[NS + 'summary'] = forum.description;
    if (forum.avatar) properties[NS + 'avatar'] = `${origin}/icon.${forum.avatar.ext}`;
    const groups = forum.groups.map(id => config.groups[id]);
    const feed = (href: string, title: string, props?: Record<string, string>) =>
        ({ rel: FEED_REL, type: 'application/feed+json', href, titles: { default: title }, ...props && { properties: props } });
    // Groups that accept posts: from everybody, or only from their moderators (RFC-4 restricted), by RFC-4 submissions.
    const posting = (group: SpaceConfig) => group.acceptPosts
        ? { [POSTING_PROP]: group.posts.restricted ? 'restricted' : 'open', [POSTING_VIA_PROP]: 'feed-submissions' } : undefined;
    const links: object[] = groups.map(group => feed(postsFeedUrl(config, group, 'json'), group.name, posting(group)));
    // The moderation queues, for moderators only (RFC-10 `restricted`): each group's, and the combined one.
    const restricted = { [ACCESS_PROP]: 'restricted' };
    links.push(...groups.map(group => feed(queueUrl(config, group), `${group.name}: moderation queue`, restricted)),
        feed(combinedQueueUrl(config), 'All moderation queues', restricted));
    if (forum.homepage)
        links.push({ rel: PAGES_REL, type: 'text/markdown', href: `${origin}/index.md`, properties: { [HOMEPAGE_PROP]: 'true' } });
    return { properties, links };
}

export async function hostMetaHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { forum, origin } = getForum(event);
    const body = hostMeta(forum, origin);
    event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': CACHE_CONTROL };
    return body;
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

// GET /groups/:group/icon.<ext>: the icon of the group's feeds (config `icon`).
export async function groupIconHandler(_log: LogContext, event: IncomingHttpRequest) {
    const space = getSpace(event);
    return imageResponse(event, space.type == 'group' ? space.icon : undefined);
}

// ---- The web interface (config.ui): feedboard-ui on every forum's host ----

// What the interface reads at /feedboard-ui-config.json: no theme selector (the theme is the forum's).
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

/** /: the interface's page, on a forum's host. Otherwise it only says that feedboard runs. */
export async function rootHandler(log: LogContext, event: IncomingHttpRequest) {
    return getConfig().ui && forumOf(requestHost(event.headers)) ? forumPageHandler(log, event) : new RawResponse('feedboard running', 'text/html; charset=utf-8');
}

const UI_ASSETS: Record<string, { type: string, body: (ui: UiConfig, forum: ForumConfig) => string | Buffer }> = {
    'feedboard-ui.js': { type: 'text/javascript; charset=utf-8', body: ui => ui.script },
    'feedboard-ui.css': { type: 'text/css; charset=utf-8', body: ui => ui.style },
    'theme.css': { type: 'text/css; charset=utf-8', body: (_ui, forum) => forum.theme ?? '' },
    'feedboard-ui-config.json': { type: 'application/json; charset=utf-8', body: () => UI_SETTINGS },
};

export const UI_ASSET_FILES = Object.keys(UI_ASSETS);

/** The interface's script and styles, the forum's theme, and the interface's settings: /<file>. */
export const forumUiAssetHandler = (file: string) => async (_log: LogContext, event: IncomingHttpRequest) => {
    const { ui, forum } = getUi(event);
    const asset = UI_ASSETS[file];
    event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': CACHE_CONTROL, 'X-Content-Type-Options': 'nosniff' };
    return new RawResponse(asset.body(ui, forum), asset.type);
};
