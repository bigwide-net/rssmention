// The forums (config.forums): groups as the boards of a site, each forum on a host of its own. The request's
// host picks the forum. /.well-known/host-meta.json describes it with the site properties of RFC-6 and lists
// the feeds of its groups (RFC-7), so that clients find all of them from the domain alone. Optionally,
// /index.md is its home page and /icon.<ext> its avatar.
import { ForumConfig, forumHost, getConfig } from '../lib/config';
import { NotFoundError } from '../lib/exceptions';
import { LogContext } from '../lib/log';
import { IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { postsFeedUrl } from '../lib/urls';

export const NS = 'https://bigwide.net/ns/';
export const FEED_REL = NS + 'feed';
export const PAGES_REL = NS + 'webpup-pages';
export const HOMEPAGE_PROP = NS + 'webpup-homepage';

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

/** The forum's host-meta.json; `origin` is where its files are (its host). */
export function hostMeta(forum: ForumConfig, origin: string) {
    const config = getConfig();
    const properties: Record<string, string> = { [NS + 'title']: forum.name };
    if (forum.description) properties[NS + 'summary'] = forum.description;
    if (forum.avatar) properties[NS + 'avatar'] = `${origin}/icon.${forum.avatar.ext}`;
    const links: object[] = forum.groups.map(id => {
        const group = config.groups[id];
        return { rel: FEED_REL, type: 'application/feed+json', href: postsFeedUrl(config, group, 'json'), titles: { default: group.name } };
    });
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

export async function forumIconHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { avatar } = getForum(event).forum;
    if (!avatar || event.pathParameters.ext != avatar.ext) throw new NotFoundError('Not found');
    setFileHeaders(event);
    return new RawResponse(avatar.data, avatar.contentType);
}
