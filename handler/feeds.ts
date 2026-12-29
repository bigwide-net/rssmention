// The feeds: posts (current and archives) and comments, each as JSON Feed and RSS. All are public, except those of
// restricted proxies.
import { getConfig, isModerator, SpaceConfig } from '../lib/config';
import { bearerToken, IdentityError, verifyIdentityToken } from '../lib/identity';
import { HttpError, NotFoundError } from '../lib/exceptions';
import { externalPostGuid, postGuidOf } from '../lib/ids';
import { LogContext } from '../lib/log';
import { FeedView, ItemView, renderJson, renderRss, renderSubmissionsXml, submissionsJson } from '../lib/render';
import { checkArchiveFile, checkCommentGuid, checkCommentOfPost, checkEnum, checkExternalGuid, checkFeedFile, checkPostGuid } from '../lib/params';
import { IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { FEED_FILE_SIZE, findComment, findPublishedPost, listArchives, PostMeta, readArchiveFile, readComments, readLog, readMentions, readPostMeta, shareCount, StoredItem } from '../lib/storage';
import { archiveFeedUrl, archiveNumber, archiveTemplate, commentsFeedUrl, commentUrl, FeedFormat, mentionUrl, parentRef, postsFeedUrl, proxyFeedUrl, spaceOrigins } from '../lib/urls';
import { hasSubmissions, proxiedFeed, ProxyError, proxyHub } from '../lib/proxy';
import { orderedCounts } from '../lib/reactions';
import { hasAccess } from '../lib/restricted';
import { hubLinks, hubUrl } from '../lib/websub';
import { getSpace } from './mention';

export const CONTENT_TYPES: Record<FeedFormat, string> = {
    json: 'application/feed+json; charset=utf-8',
    xml: 'application/rss+xml; charset=utf-8',
};

export const renderFeed = (format: FeedFormat, feed: FeedView) => format == 'json' ? renderJson(getConfig(), feed) : renderRss(getConfig(), feed);

// Feeds are data: a browser that opens one (RSS is rendered as an XML document) must not run what is in it, e.g. a
// script element in a proxied source.
const FEED_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'" };

function respond(event: IncomingHttpRequest, format: FeedFormat, feed: FeedView): RawResponse {
    const config = getConfig();
    const links = [`<${commentUrl(config, feed.space)}>; rel="webmention"`, ...(feed.hub ? [hubLinks(feed.hub, feed.url(format))] : [])];
    event.responseHeaders = { ...event.responseHeaders, ...FEED_HEADERS, Link: links.join(', ') };
    return new RawResponse(renderFeed(format, feed), CONTENT_TYPES[format]);
}

function getGroup(event: IncomingHttpRequest): SpaceConfig {
    const space = getSpace(event);
    if (space.type != 'group') throw new NotFoundError('Unknown group');
    return space;
}

// The reaction counts of a post or comment, in the order of the space's reactions.
const reactionCounts = (space: SpaceConfig, meta: PostMeta | undefined, guid: string) => orderedCounts(space.reactions, meta?.reactions?.[guid]);

async function postViews(group: SpaceConfig, items: StoredItem[]): Promise<ItemView[]> {
    const config = getConfig();
    const views: ItemView[] = [];
    for (const item of items) {
        const meta = await readPostMeta(group.path, item.id);
        views.push({
            item,
            comments: { feedUrl: f => commentsFeedUrl(config, group, item.id, f), count: meta?.counts[item.id] ?? 0, total: meta?.total ?? 0 },
            allowComments: meta?.allowComments ?? false,
            reactions: reactionCounts(group, meta, item.id),
        });
    }
    return views;
}

// A group's posts feed, a WebSub topic while the hub is on.
export async function postsFeedView(group: SpaceConfig): Promise<FeedView> {
    const config = getConfig();
    const archives = await listArchives(group.path, 'published');
    const newest = archives[archives.length - 1];
    return {
        space: group,
        title: group.name,
        description: group.topic,
        url: f => postsFeedUrl(config, group, f),
        ...(config.websub.enabled ? { hub: hubUrl(config) } : {}),
        archives: newest === undefined ? undefined : {
            newest: f => archiveFeedUrl(config, group, archiveNumber(newest), f),
            template: f => archiveTemplate(config, group, f),
            size: FEED_FILE_SIZE,
        },
        items: await postViews(group, await readLog(group.path, 'published')),
    };
}

/**
 * GET /groups/:group/posts.(json|xml). With restricted posts (Feed Submissions), the feed takes an optional identity
 * token (Restricted Feeds `optional`): a reader that sends a read token gets the posts policy only if its domain may
 * post.
 */
export function postsFeedHandler(format: FeedFormat) {
    return async (_log: LogContext, event: IncomingHttpRequest) => {
        const group = getGroup(event);
        const view = await postsFeedView(group);
        if (group.posts.restricted) {
            const token = bearerToken(event.headers);
            if (token) {
                const { host } = await verifyIdentityToken(token, spaceOrigins(getConfig(), group), true);
                view.postsHidden = !isModerator(group, host);
                // A personal view: no shared caches. Authentication-Info names the domain it is for, so that the reader
                // knows that its token counted (an answer without it, e.g. from a cache, is everybody's).
                event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': 'private, no-store', 'Authentication-Info': `identity="${host}"` };
            }
            event.responseHeaders = { ...event.responseHeaders, 'WWW-Authenticate': 'Bearer identity="optional"', Vary: 'Authorization' };
        }
        return respond(event, format, view);
    };
}

// GET /groups/:group/archive/posts.<number>.(json|xml): a JSON Feed archive of the posts feed.
export async function archiveFeedHandler(_log: LogContext, event: IncomingHttpRequest) {
    const config = getConfig();
    const group = getGroup(event);
    const { n, format } = checkArchiveFile(event.pathParameters.file, 'archive');
    const archives = await listArchives(group.path, 'published');
    if (!archives.includes(n))
        throw new NotFoundError('Unknown archive');
    const number = archiveNumber(n);
    const file = await readArchiveFile(group.path, 'published', n);
    return respond(event, format, {
        space: group,
        title: `${group.name} (archive ${number})`,
        description: group.topic,
        url: f => archiveFeedUrl(config, group, number, f),
        archive: {
            feed: f => postsFeedUrl(config, group, f),
            number,
            older: n > 1 ? f => archiveFeedUrl(config, group, number - 1, f) : undefined,
            ...(n == archives[archives.length - 1] && file.nextIndex !== undefined ? { nextIndex: file.nextIndex } : {}),
        },
        items: await postViews(group, file.items),
    });
}

const SHOW_VALUES = ['all', 'comments', 'mentions'] as const;
type Show = typeof SHOW_VALUES[number];

// Renders the direct replies to a post or comment. `external` is the post's guid in the feed of a
// feedComments space; `meta` is undefined for posts of a feed before their first reply.
async function repliesFeed(event: IncomingHttpRequest, format: FeedFormat, space: SpaceConfig, postGuid: string, parentGuid: string,
                           meta: PostMeta | undefined, show: Show, external?: string): Promise<RawResponse> {
    const config = getConfig();
    let parent: StoredItem | undefined;
    if (parentGuid != postGuid) parent = await findComment(space.path, parentGuid);
    else if (space.type == 'group') parent = await findPublishedPost(space.path, postGuid);
    if (!parent && (parentGuid != postGuid || space.type == 'group')) throw new NotFoundError(parentGuid == postGuid ? 'Unknown post' : 'Unknown comment');

    const what = parent?.title ? `"${parent.title}"` : parentGuid == postGuid ? 'a post' : 'a comment';
    // Feed Submissions: the feed's title for comments on a post, the parent's own title (if any) for replies to a
    // comment.
    const feedTitle = parentGuid == postGuid ? space.name : parent?.title;
    const inReplyTo = (f: FeedFormat) => ({ value: parentRef(config, space, parentGuid, f, external, meta?.archive), ...(feedTitle ? { feedTitle } : {}) });
    const comments = meta && show != 'mentions' ? await readComments(space.path, parentGuid) : [];
    const mentions = meta && show != 'comments' && parentGuid == postGuid && space.type == 'feed' ? await readMentions(space.path, postGuid) : [];
    const items: ItemView[] = [
        ...comments.map(item => ({
            item,
            inReplyTo,
            comments: { feedUrl: (f: FeedFormat) => commentsFeedUrl(config, space, item.id, f), count: meta!.counts[item.id] ?? 0 },
            reactions: reactionCounts(space, meta, item.id),
        })),
        ...mentions.map(item => ({ item, inReplyTo, mention: true })),
    ].sort((a, b) => a.item.date_published.localeCompare(b.item.date_published));
    const query = show == 'all' ? '' : `?show=${show}`;
    return respond(event, format, {
        space,
        title: `${space.name}: ${show == 'mentions' ? 'mentions of' : 'replies to'} ${what}`,
        description: space.topic,
        url: f => commentsFeedUrl(config, space, parentGuid, f, external) + query,
        // The Reactions RFC: the counts of a post in a feed that the server doesn't write are on its comment feed
        ...(parentGuid == postGuid && space.type == 'feed' ? { reactions: reactionCounts(space, meta, postGuid), shares: shareCount(meta) } : {}),
        items,
    });
}

// GET /groups/:group/comments/:post/comments.(json|xml) and /groups/:group/comments/:post/:parent/comments.(json|xml).
export function commentsFeedHandler(format: FeedFormat) {
    return async (_log: LogContext, event: IncomingHttpRequest) => {
        const group = getGroup(event);
        const postGuid = checkPostGuid(event.pathParameters.post, 'post');
        const parentGuid = event.pathParameters.parent === undefined ? postGuid : checkCommentOfPost(event.pathParameters.parent, postGuid, 'parent');
        const meta = await readPostMeta(group.path, postGuid);
        if (!meta) throw new NotFoundError('Unknown post');
        return repliesFeed(event, format, group, postGuid, parentGuid, meta, 'comments');
    };
}

function getFeedSpace(event: IncomingHttpRequest): SpaceConfig {
    const space = getSpace(event);
    if (space.type != 'feed') throw new NotFoundError('Unknown feed');
    return space;
}

type FeedHandler = (log: LogContext, event: IncomingHttpRequest) => Promise<RawResponse>;

const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', Vary: 'Authorization' };

/**
 * A feed of a feed space that only some domains may read if the space is a restricted proxy (lib/restricted.ts): 401 without a
 * valid identity token, 403 for a domain without access. That is checked before anything else, so that nobody else
 * learns what exists.
 */
const withAccess = (handler: FeedHandler): FeedHandler => async (log, event) => {
    const space = getFeedSpace(event);
    if (!space.proxy?.restricted) return handler(log, event);
    event.responseHeaders = { ...event.responseHeaders, ...PRIVATE_HEADERS };
    try {
        const token = bearerToken(event.headers);
        if (!token)
            throw new IdentityError(401, `Only some domains can read ${space.name}. `
                + 'Use a feed reader that supports identity tokens, and subscribe as yourself.', undefined, space.name);
        const { host } = await verifyIdentityToken(token, spaceOrigins(getConfig(), space), true);
        if (!await hasAccess(space, host)) throw new HttpError('Forbidden', 403, `@${host} has no access to ${space.name}`);
        return await handler(log, event);
    } catch (err) {
        // The message names the source, which readers could fetch themselves. The dashboard shows it.
        const error = err instanceof ProxyError ? new ProxyError('The source of this feed could not be read') : err;
        if (error instanceof HttpError) error.headers = { ...error.headers, ...PRIVATE_HEADERS };
        throw error;
    }
};

// GET /comments/:feed/post/<guid>.(json|xml)[?show=all|comments|mentions]: the comments and mentions of a
// post of the feed, by the post's own guid. An empty feed before the first reply.
export const feedPostRepliesHandler = withAccess(async (_log, event) => {
    const space = getFeedSpace(event);
    const show = checkEnum(event.queryStringParameters.show, 'show', SHOW_VALUES, 'all');
    const { base, format } = checkFeedFile(event.pathParameters.file, 'feed');
    const external = checkExternalGuid(base, 'post');
    const postGuid = externalPostGuid(space.id, external);
    const meta = await readPostMeta(space.path, postGuid);
    return repliesFeed(event, format, space, postGuid, postGuid, meta, show, external);
});

// GET /comments/:feed/comment/<comment guid>.(json|xml): the replies to a comment.
export const feedCommentRepliesHandler = withAccess(async (_log, event) => {
    const space = getFeedSpace(event);
    const { base, format } = checkFeedFile(event.pathParameters.file, 'feed');
    const guid = checkCommentGuid(base, 'comment');
    const postGuid = postGuidOf(guid);
    const meta = await readPostMeta(space.path, postGuid);
    if (!meta) throw new NotFoundError('Unknown comment');
    return repliesFeed(event, format, space, postGuid, guid, meta, 'comments', meta.external);
});

/**
 * GET /proxy/:feed.(json|xml): the feed of a proxy, fetched from its source of that format, with its
 * comments and hub added (lib/proxy.ts). 502 if the source can't be read.
 */
export function proxyFeedHandler(format: FeedFormat) {
    return withAccess(async (_log, event) => {
        const config = getConfig();
        const space = getFeedSpace(event);
        if (!space.proxy?.sources[format]) throw new NotFoundError(`This feed has no proxied ${format == 'json' ? 'JSON Feed' : 'RSS feed'}`);
        const body = await proxiedFeed(config, space, format);
        const hub = proxyHub(config, space);
        const links = [
            ...(space.acceptMentions && hasSubmissions(space.proxy.add) ? [`<${mentionUrl(config, space)}>; rel="webmention"`] : []),
            ...(hub ? [hubLinks(hub, proxyFeedUrl(config, space, format))] : []),
        ];
        event.responseHeaders = { ...event.responseHeaders, ...FEED_HEADERS, ...links.length ? { Link: links.join(', ') } : {} };
        return new RawResponse(body, CONTENT_TYPES[format]);
    });
}

// GET /groups/:group/submissions.(json|xml) and /comments/:feed/submissions.(json|xml): the submissions
// element alone, for feeds to include.
export function submissionsHandler(format: FeedFormat) {
    return async (_log: LogContext, event: IncomingHttpRequest) => {
        const config = getConfig();
        const space = getSpace(event);
        return format == 'json'
            ? { _submissions: submissionsJson(config, space) }
            : new RawResponse(renderSubmissionsXml(config, space), 'application/xml; charset=utf-8');
    };
}
