// The forum (config.forum): its groups as boards of one site. /.well-known/host-meta.json describes it
// with the site properties of RFC-6 and lists the feeds of its groups (RFC-7), so that clients find all
// of them from the domain alone. Optionally, /index.md is its home page and /icon.<ext> its avatar.
import { ForumConfig, getConfig } from '../lib/config';
import { NotFoundError } from '../lib/exceptions';
import { LogContext } from '../lib/log';
import { IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { forumHomepageUrl, forumIconUrl, postsFeedUrl } from '../lib/urls';

export const NS = 'https://bigwide.net/ns/';
export const FEED_REL = NS + 'feed';
export const PAGES_REL = NS + 'webpup-pages';
export const HOMEPAGE_PROP = NS + 'webpup-homepage';

// The files change only with the config, i.e. on a restart.
const CACHE_CONTROL = 'public, max-age=300';

function getForum(): ForumConfig {
    const forum = getConfig().forum;
    if (!forum) throw new NotFoundError('No forum configured');
    return forum;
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

export function hostMeta() {
    const config = getConfig(), forum = getForum();
    const properties: Record<string, string> = { [NS + 'title']: forum.name };
    if (forum.description) properties[NS + 'summary'] = forum.description;
    if (forum.avatar) properties[NS + 'avatar'] = forumIconUrl(config, forum.avatar.ext);
    const links: object[] = forum.groups.map(id => {
        const group = config.groups[id];
        return { rel: FEED_REL, type: 'application/feed+json', href: postsFeedUrl(config, group, 'json'), titles: { default: group.name } };
    });
    if (forum.homepage)
        links.push({ rel: PAGES_REL, type: 'text/markdown', href: forumHomepageUrl(config), properties: { [HOMEPAGE_PROP]: 'true' } });
    return { properties, links };
}

export async function hostMetaHandler(_log: LogContext, event: IncomingHttpRequest) {
    const body = hostMeta();
    event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': CACHE_CONTROL };
    return body;
}

export async function forumHomepageHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { homepage } = getForum();
    if (homepage === undefined) throw new NotFoundError('The forum has no home page');
    setFileHeaders(event);
    return new RawResponse(homepage, 'text/markdown; charset=utf-8');
}

export async function forumIconHandler(_log: LogContext, event: IncomingHttpRequest) {
    const { avatar } = getForum();
    if (!avatar || event.pathParameters.ext != avatar.ext) throw new NotFoundError('Not found');
    setFileHeaders(event);
    return new RawResponse(avatar.data, avatar.contentType);
}
