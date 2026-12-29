import { allSpaces, Config, SpaceConfig } from './config';
import { InvalidRequestError } from './exceptions';
import { externalPostGuid, isPostGuid, isValidGuid, parentGuidOf, postGuidOf } from './ids';
import { isValidExternalGuid } from './sanitize';

export type FeedFormat = 'json' | 'xml';

// The public URL that the space's URLs are built from: its own (e.g. on a host of its own), else baseUrl.
export const spaceRootUrl = (config: Config, space: SpaceConfig) => space.baseUrl ?? config.baseUrl;

// The base URL of a group (/groups/<id>) or of the comments of a feed (/comments/<id>).
export function spaceBaseUrl(config: Config, space: SpaceConfig): string {
    return `${spaceRootUrl(config, space)}/${space.path}`;
}

/** The origins of this server: baseUrl's, and those of the groups and feeds with a baseUrl of their own. */
export const ownOrigins = (config: Config): string[] =>
    [...new Set([config.baseUrl, ...allSpaces(config).flatMap(s => s.baseUrl ?? [])].map(u => new URL(u).origin))];

/** The origins that identity tokens for the space may name (Identity Tokens `aud`): its own first; for a group with a baseUrl
 *  of its own also baseUrl's, for readers that follow it at its address there. */
export const spaceOrigins = (config: Config, space: SpaceConfig): string[] =>
    [...new Set([spaceRootUrl(config, space), ...(space.type == 'group' ? [config.baseUrl] : [])].map(u => new URL(u).origin))];

// A URL of a group below the global baseUrl, where the group is available too (and was, before it got a baseUrl of its
// own), as the group's own URL. Other URLs stay.
function canonicalUrl(config: Config, space: SpaceConfig, url: URL): URL {
    const global = new URL(`${config.baseUrl}/${space.path}/`).href;
    return space.type == 'group' && space.baseUrl && url.href.startsWith(global)
        ? new URL(`${spaceBaseUrl(config, space)}/${url.href.substring(global.length)}`) : url;
}

/**
 * The icon of a group's feeds: the group's own (config `icon`), else the avatar of the forum it is a board of.
 * Without `space` (the combined queue): the avatar of the forum on baseUrl's host, or of the only forum.
 * Undefined for the comments of feeds, and without either.
 */
export function iconUrl(config: Config, space?: SpaceConfig): string | undefined {
    if (space?.icon) return `${spaceBaseUrl(config, space)}/icon.${space.icon.ext}`;
    const base = new URL(config.baseUrl), forums = config.forums;
    const forum = space
        ? space.type == 'group' ? forums.find(f => f.groups.includes(space.id)) : undefined
        : forums.find(f => f.host == base.host) ?? forums.find(f => f.host == '*') ?? (forums.length == 1 ? forums[0] : undefined);
    return forum?.avatar && `${forum.host == '*' ? base.origin : `https://${forum.host}`}/icon.${forum.avatar.ext}`;
}

/** The space's terms of service: its URL, or that of its file (config `tos` naming a file). */
export function tosUrl(config: Config, space: SpaceConfig): string | undefined {
    return space.tosFile ? `${spaceBaseUrl(config, space)}/tos.${space.tosFile.ext}` : space.tos;
}

export function postsFeedUrl(config: Config, space: SpaceConfig, format: FeedFormat): string {
    return `${spaceBaseUrl(config, space)}/posts.${format}`;
}

// JSON Feed archive `number` (from 0) of the posts feed. Numbers have at least six digits.
export function archiveFeedUrl(config: Config, space: SpaceConfig, number: number, format: FeedFormat): string {
    return archiveTemplate(config, space, format).replace('{number}', String(number).padStart(6, '0'));
}

export function archiveTemplate(config: Config, space: SpaceConfig, format: FeedFormat): string {
    return `${spaceBaseUrl(config, space)}/archive/posts.{number}.${format}`;
}

// The JSON Feed Archives number of the archive file group-published-<n>.json, which counts from 1.
export const archiveNumber = (n: number) => n - 1;

// A proxy: the feed as rssmention serves it, with its comments added.
export const proxyFeedUrl = (config: Config, space: SpaceConfig, format: FeedFormat) => proxyUrl(spaceRootUrl(config, space), space.id, format);
export const proxyUrl = (baseUrl: string, id: string, format: FeedFormat) => `${baseUrl}/proxy/${id}.${format}`;

// The URLs at which a feed space's feed is published, and fetched: for a proxy, its sources.
export const sourceFeeds = (space: SpaceConfig): string[] => space.proxy ? Object.values(space.proxy.sources) as string[] : space.feeds!;

// A guid in a URL fragment or path segment: encoded as little as possible, so that URLs stay readable.
export const encodeGuid = (guid: string) => encodeURI(guid).replace(/#/g, '%23');
const encodeGuidSegment = (guid: string) => encodeURI(guid).replace(/[#?/]/g, c => encodeURIComponent(c));

// Feeds only: the comments (and mentions) of a post of the feed, addressed by the post's own guid. The
// feed's owner links it in source:comments without asking the server.
export function postRepliesUrl(config: Config, space: SpaceConfig, externalGuid: string, format: FeedFormat): string {
    return `${spaceBaseUrl(config, space)}/post/${encodeGuidSegment(externalGuid)}.${format}`;
}

/**
 * The feed with the direct replies to `parentGuid` (a post or a comment). For feeds, replies to a post
 * are addressed by the post's own guid, which must be given as `externalGuid`.
 */
export function commentsFeedUrl(config: Config, space: SpaceConfig, parentGuid: string, format: FeedFormat, externalGuid?: string): string {
    const postGuid = postGuidOf(parentGuid);
    if (space.type == 'feed') {
        if (parentGuid != postGuid) return `${spaceBaseUrl(config, space)}/comment/${parentGuid}.${format}`;
        if (externalGuid === undefined) throw new Error('externalGuid is required for replies to feed posts');
        return postRepliesUrl(config, space, externalGuid, format);
    }
    const sub = parentGuid == postGuid ? '' : `/${parentGuid}`;
    return `${spaceBaseUrl(config, space)}/comments/${postGuid}${sub}/comments.${format}`;
}

/**
 * The feed that contains the item (post, comment or mention) with the given guid, plus #guid. For a
 * post of a group, given the archive file that holds it (`archive`, PostMeta.archive), its JSON Feed Archives item
 * address: the archive plus #guid, which never changes.
 */
export function itemUrl(config: Config, space: SpaceConfig, guid: string, format: FeedFormat, externalGuid?: string, archive?: number): string {
    const parent = parentGuidOf(guid);
    const feed = parent ? commentsFeedUrl(config, space, parent, format, externalGuid)
        : archive ? archiveFeedUrl(config, space, archiveNumber(archive), format) : postsFeedUrl(config, space, format);
    return `${feed}#${encodeGuid(guid)}`;
}

// A post of the configured feed as a reference: the feed URL in the given format (the one with the
// matching extension, else the first) plus #guid.
export function feedPostRef(space: SpaceConfig, externalGuid: string, format: FeedFormat): string {
    const feeds = space.feeds!;
    const feed = feeds.find(f => new URL(f).pathname.endsWith('.' + format)) ?? feeds[0];
    return `${feed}#${encodeGuid(externalGuid)}`;
}

/**
 * The address of the item a reply answers, as the reply's inReplyTo: for a post of a feedComments
 * space the post in the feed (`externalGuid` required), otherwise the item in the feed that contains it.
 */
export function parentRef(config: Config, space: SpaceConfig, parentGuid: string, format: FeedFormat, externalGuid?: string, archive?: number): string {
    return parentGuid == postGuidOf(parentGuid) && space.type == 'feed'
        ? feedPostRef(space, externalGuid!, format)
        : itemUrl(config, space, parentGuid, format, externalGuid, archive);
}

// The URL without its fragment.
export function withoutFragment(ref: string): string {
    const url = new URL(ref);
    url.hash = '';
    return url.href;
}

export function submissionsUrl(config: Config, space: SpaceConfig, format: FeedFormat): string {
    return `${spaceBaseUrl(config, space)}/submissions.${format}`;
}

// The Feed Submissions webmention endpoint for posts and comments.
export function commentUrl(config: Config, space: SpaceConfig): string {
    return `${spaceBaseUrl(config, space)}/comment`;
}

// The webmention endpoint for mentions (feeds only).
export function mentionUrl(config: Config, space: SpaceConfig): string {
    return `${spaceBaseUrl(config, space)}/mention`;
}

// The moderation queue of all spaces that the reader moderates.
export function combinedQueueUrl(config: Config): string {
    return `${config.baseUrl}/queue.json`;
}

// The moderation queue: a JSON Feed for the space's moderators (Restricted Feeds `restricted`), with feed actions.
export function queueUrl(config: Config, space: SpaceConfig): string {
    return `${spaceBaseUrl(config, space)}/queue.json`;
}

// The URL template of a moderation action (approve, reject), with {id} for the submission's guid.
export function queueActionTemplate(config: Config, space: SpaceConfig, action: 'approve' | 'reject' | 'dismiss'): string {
    return `${spaceBaseUrl(config, space)}/queue/${action}/{id}`;
}

export function statusUrl(config: Config, space: SpaceConfig, guid: string): string {
    return `${spaceBaseUrl(config, space)}/status/${guid}`;
}

export type Target =
    | { kind: 'group' }            // a new post
    // replying to a post (external: its guid in the feed of a feedComments space; archive: the
    // JSON Feed archive of that feed that the target names instead of the feed, still to be checked)
    | { kind: 'post', guid: string, external?: string, archive?: string }
    | { kind: 'comment', guid: string }; // a comment replying to a comment

function decodeFragment(hash: string): string {
    try {
        return decodeURIComponent(hash.replace(/^#/, ''));
    } catch {
        return hash.replace(/^#/, '');
    }
}

function decodeSegment(s: string): string {
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
}

function commentTarget(fragment: string, feedParent: string): Target {
    if (!fragment)
        throw new InvalidRequestError('comment targets require a #guid fragment');
    if (!isValidGuid(fragment) || isPostGuid(fragment) || parentGuidOf(fragment) != feedParent)
        throw new InvalidRequestError('target fragment does not reference a comment in this feed');
    return { kind: 'comment', guid: fragment };
}

// A post of the feed of a feedComments space, by its guid in the target's fragment.
function feedPostTarget(space: SpaceConfig, url: URL, archive?: string): Target {
    const external = decodeFragment(url.hash);
    if (!external)
        throw new InvalidRequestError('target must reference a post of the feed with #guid');
    if (!isValidExternalGuid(external))
        throw new InvalidRequestError('the guid in the target fragment must be printable ASCII of at most 512 characters');
    return { kind: 'post', guid: externalPostGuid(space.id, external), external, ...(archive ? { archive } : {}) };
}

// Targets of a feedComments space: <feed URL>#<post guid>, a comment in one of its replies feeds, or
// <archive URL>#<post guid> for a JSON Feed archive of the feed (any other feed on the feed's host).
function parseFeedTarget(config: Config, space: SpaceConfig, url: URL): Target {
    const feed = new URL(url.href);
    feed.hash = '';
    if (space.feeds!.includes(feed.href))
        return feedPostTarget(space, url);
    const prefix = new URL(spaceBaseUrl(config, space) + '/');
    const own = url.origin == prefix.origin && url.pathname.startsWith(prefix.pathname);
    if (!own && sourceFeeds(space).some(f => new URL(f).origin == url.origin))
        return feedPostTarget(space, url, feed.href);
    if (!own || url.search)
        throw new InvalidRequestError(`target must be a post of ${space.feeds![0]} or a comment in one of its replies feeds`);
    const path = url.pathname.substring(prefix.pathname.length);
    const m = /^(post|comment)\/([^/]+)\.(json|xml)$/.exec(path);
    if (!m)
        throw new InvalidRequestError(`target must be a post of ${space.feeds![0]} or a comment in one of its replies feeds`);
    const segment = decodeSegment(m[2]);
    if (!isValidExternalGuid(segment))
        throw new InvalidRequestError('target does not reference a valid post or comment');
    const feedParent = m[1] == 'post' ? externalPostGuid(space.id, segment) : segment;
    return commentTarget(decodeFragment(url.hash), feedParent);
}

/**
 * Parses a webmention target. For groups, accepted are the group's posts feed (new post), the posts
 * feed or a posts archive with #post-guid (comment on a post), and the comments feed containing a
 * comment with #comment-guid (reply to that comment). The .xml and .json variants are equivalent.
 * For feeds, see parseFeedTarget().
 */
export function parseTarget(config: Config, space: SpaceConfig, target: string): Target {
    let url: URL;
    try {
        url = new URL(target);
    } catch {
        throw new InvalidRequestError('target is not a valid URL');
    }
    if (space.type == 'feed')
        return parseFeedTarget(config, space, url);
    url = canonicalUrl(config, space, url);
    const prefix = new URL(spaceBaseUrl(config, space) + '/');
    if (url.origin != prefix.origin || !url.pathname.startsWith(prefix.pathname) || url.search)
        throw new InvalidRequestError(`target must be a feed of group ${space.id} on this server`);
    const path = url.pathname.substring(prefix.pathname.length);
    const fragment = decodeFragment(url.hash);

    // The posts feed and its JSON Feed archives, posts.<number>.json
    if (/^posts\.(json|xml)$/.test(path) || /^archive\/posts\.\d{6,}\.(json|xml)$/.test(path)) {
        if (!fragment) {
            if (path.startsWith('archive/'))
                throw new InvalidRequestError('new posts must target the posts feed, not an archive');
            return { kind: 'group' };
        }
        if (!isPostGuid(fragment))
            throw new InvalidRequestError('target fragment is not a post guid of this group');
        return { kind: 'post', guid: fragment };
    }
    const m = /^comments\/([^/]+)(?:\/([^/]+))?\/comments\.(json|xml)$/.exec(path);
    if (m) {
        const target = commentTarget(fragment, m[2] ?? m[1]);
        if (postGuidOf((target as { guid: string }).guid) != m[1])
            throw new InvalidRequestError('target fragment does not reference a comment in this feed');
        return target;
    }
    throw new InvalidRequestError(`target must be a feed of group ${space.id} on this server`);
}

/**
 * Normalizes a feed reference for comparison: .xml and .json variants are equal, the fragment is
 * decoded. With a space, all URLs of its `feeds` count as the same feed, and a group's URLs below the global
 * baseUrl as those below its own.
 */
export function normalizeFeedRef(config: Config, ref: string, space?: SpaceConfig): string | undefined {
    try {
        let url = new URL(ref.trim());
        if (space) url = canonicalUrl(config, space, url);
        const fragment = decodeFragment(url.hash);
        url.hash = '';
        if (space?.feeds?.includes(url.href))
            return space.feeds[0] + (fragment ? '#' + fragment : '');
        url.pathname = url.pathname.replace(/\.xml$/, '.json');
        return url.href + (fragment ? '#' + fragment : '');
    } catch {
        return undefined;
    }
}

// The source URL as a stable key, used to recognize re-sent webmentions (edits and deletes).
export function sourceKey(source: string): string {
    return new URL(source).href;
}
