// Renders group and comment feeds as JSON Feed and RSS 2.0. Every feed carries the full submission
// configuration (rm:submissions / _submissions), so clients can post without other knowledge.
// Mentions are marked with _mention / rm:mention, which says how they are republished (always "link").
// Posts and comments carry the counts of their RFC-16 reactions (_reactions / rm:reaction).
import { CommentRules, Config, RSSMENTION_NS, SpaceConfig, SubmissionRules } from './config';
import { escapeHtml } from './content';
import { SOURCE_ABOUT, StoredItem } from './storage';
import { stripXmlInvalid } from './sanitize';
import { commentUrl, FeedFormat, iconUrl, mentionUrl, tosUrl, withoutFragment } from './urls';

export const SOURCE_NS = 'http://source.scripting.com/';

// The item a reply answers: its address, and the title of its feed (a post) or its own title (a comment).
// `url`: its web page, if known, which the "In reply to …" line links instead of the address.
export interface InReplyTo {
    value: string;
    feedTitle?: string;
    url?: string;
}

/**
 * The "In reply to …" line, the fallback HTML of inReplyTo (RFC-1, RFC-8), for readers without inReplyTo:
 * linking `href`, with `text` (the feed's title, else the address) as the link text.
 */
export const replyFallbackHtml = (href: string, text: string) =>
    `<p class="without-extension-source-inreplyto">In reply to <a href="${escapeHtml(href)}">${escapeHtml(text)}</a></p>`;

// The body of a republished item: comments and mentions start with the "In reply to …" line, which
// rssmention adds (RFC-4: clients don't send it, and submitted ones were removed). Posts have no inReplyTo.
const itemHtml = (view: ItemView, ref: InReplyTo | undefined) =>
    (ref ? replyFallbackHtml(ref.url ?? ref.value, ref.feedTitle ?? ref.value) : '') + view.item.content_html;

export interface ItemView {
    item: StoredItem;
    inReplyTo?: (format: FeedFormat) => InReplyTo;
    comments?: { feedUrl: (format: FeedFormat) => string, count: number, total?: number };
    allowComments?: boolean; // posts only
    mention?: boolean; // the item is a mention, republished as a link
    reactions?: Record<string, number>; // RFC-16 counts, in the order to show
}

// The archives of a feed file (RFC-13 in JSON Feed, RFC 5005 in RSS): the newest archive, the URL
// template of all archives, and their size.
export interface ArchivesView {
    newest: (format: FeedFormat) => string;
    template: (format: FeedFormat) => string;
    size: number;
}

// An archive: the feed file it belongs to, its number, the next older archive, and in the newest
// archive the index of the next item.
export interface ArchiveView {
    feed: (format: FeedFormat) => string;
    number: number;
    older?: (format: FeedFormat) => string;
    nextIndex?: number;
}

export interface FeedView {
    space: SpaceConfig;
    title: string;
    description: string;
    url: (format: FeedFormat) => string;
    // the WebSub hub of the feed, if it is a topic
    hub?: string;
    // true for a reader whose domain may not post to a group with restricted posts: no posts policy (RFC-4)
    postsHidden?: boolean;
    archives?: ArchivesView; // a feed file with archives
    archive?: ArchiveView; // an archive
    // RFC-16: the counts of the item whose replies the feed holds, if the server doesn't write its feed (feedComments)
    reactions?: Record<string, number>;
    // RFC-17: the share count of that item, a number or "100+"
    shares?: number | string;
    items: ItemView[];
}

export const ARCHIVE_ABOUT = 'https://github.com/bigwide-net/RFCs/blob/main/RFC-13-JSON-Feed-Archives.md';

const POLICY_KEYS: (keyof CommentRules)[] = ['minLength', 'maxLength', 'urlAutoLinking', 'allowStyle', 'allowLinks', 'allowCode', 'allowQuote',
    'allowImages', 'allowTables', 'allowLists', 'allowHeadlines', 'requireSocialSpec', 'title', 'allowEdit', 'allowDelete', 'restricted', 'commentLimit', 'maxDepth'];

export function policies(rules: SubmissionRules | CommentRules): Record<string, string | number | boolean> {
    const result: Record<string, string | number | boolean> = {};
    for (const key of POLICY_KEYS)
        if ((rules as any)[key] !== undefined) result[key] = (rules as any)[key];
    return result;
}

// How mentions are republished: only as a link (with title). RFC-4 would also allow "summary".
export const MENTION_REPUBLISH = 'link';

// `posts` false: without the posts policy, for a reader whose domain may not post (RFC-4 restricted).
export function submissionsJson(config: Config, space: SpaceConfig, posts = true) {
    return {
        about: RSSMENTION_NS,
        url: commentUrl(config, space),
        ...(tosUrl(config, space) ? { tos: tosUrl(config, space) } : {}),
        policies: {
            ...(space.acceptPosts && posts ? { posts: policies(space.posts) } : {}),
            ...(space.acceptComments ? { comments: policies(space.comments) } : {}),
            ...(space.reactions ? { reactions: space.reactions.join('') } : {}),
            ...(space.acceptMentions ? { mentions: { url: mentionUrl(config, space), republish: MENTION_REPUBLISH } } : {}),
        },
        // rssmention always republishes in full; RFC-4 also defines 'summary' and 'no'.
        republish: 'full',
    };
}

// RFC-4 commenting flags of an item: allowComments of posts, notifyReplies: false of any item.
function commenting(view: ItemView): Record<string, boolean> {
    return {
        ...(view.allowComments !== undefined ? { allowComments: view.allowComments } : {}),
        ...(view.item._rssmention.notifyReplies === false ? { notifyReplies: false } : {}),
    };
}

// RFC-1 inReplyTo in object form: the address, the feed that contains it and a title.
function inReplyToFields(ref: InReplyTo) {
    return { feedUrl: withoutFragment(ref.value), ...(ref.feedTitle ? { feedTitle: ref.feedTitle } : {}) };
}

// ---- JSON Feed ----

function jsonItem(view: ItemView) {
    // Posts, comments and mentions never carry actions (RFC-9), whatever was stored.
    const { _rssmention, _source, _actions, ...item } = view.item as StoredItem & { _actions?: unknown };
    const source: Record<string, any> = { about: SOURCE_ABOUT };
    if (_source?.markdown) source.markdown = _source.markdown;
    if (_source?.accounts) source.accounts = _source.accounts;
    const ref = view.inReplyTo?.('json');
    if (ref) source.inReplyTo = { value: ref.value, ...inReplyToFields(ref) };
    const flags = commenting(view);
    if (view.comments)
        source.comments = { feedUrl: view.comments.feedUrl('json'), count: view.comments.count, ...(view.comments.total !== undefined ? { total: view.comments.total } : {}) };
    const index = _rssmention.index;
    return {
        ...item,
        content_html: itemHtml(view, ref),
        _source: source,
        ...(index !== undefined ? { _archive: { index } } : {}),
        ...(Object.keys(flags).length ? { _commenting: { about: RSSMENTION_NS, ...flags } } : {}),
        ...(view.mention ? { _mention: { about: RSSMENTION_NS, republish: MENTION_REPUBLISH } } : {}),
        ...(view.reactions ? { _reactions: view.reactions } : {}),
    };
}

// RFC-13 _archive of a feed file or an archive.
function archiveJson(feed: FeedView) {
    const { archives, archive } = feed;
    if (archives)
        return { about: ARCHIVE_ABOUT, archive_url: archives.newest('json'), archive_template: archives.template('json'), archive_size: archives.size };
    if (archive)
        return { about: ARCHIVE_ABOUT, updates_url: archive.feed('json'), number: archive.number, ...(archive.nextIndex !== undefined ? { next_index: archive.nextIndex } : {}) };
    return undefined;
}

export function renderJson(config: Config, feed: FeedView): string {
    // In a feed file with archives, next_url equals archive_url, for readers that don't know RFC-13.
    const next = feed.archives?.newest ?? feed.archive?.older;
    const archive = archiveJson(feed);
    const icon = iconUrl(config, feed.space);
    return JSON.stringify({
        version: 'https://jsonfeed.org/version/1.1',
        title: feed.title,
        description: feed.description,
        home_page_url: feed.url('json'),
        feed_url: feed.url('json'),
        ...(icon ? { icon, favicon: icon } : {}),
        ...(feed.archive ? { user_comment: `This is an archive of ${feed.archive.feed('json')}. New items appear in the feed at _archive.updates_url, older ones are in the archive at next_url.` } : {}),
        ...(next ? { next_url: next('json') } : {}),
        ...(feed.hub ? { hubs: [{ type: 'WebSub', url: feed.hub }] } : {}),
        // RFC-13: archives leave out what describes the live feed
        ...(feed.archive ? {} : { _submissions: submissionsJson(config, feed.space, !feed.postsHidden) }),
        ...(feed.space.socialSpec ? { _source: { about: SOURCE_ABOUT, accounts: { socialspec: '@' + feed.space.socialSpec } } } : {}),
        ...(archive ? { _archive: archive } : {}),
        ...(feed.reactions ? { _reactions: feed.reactions } : {}),
        ...(feed.shares ? { _shares: { count: feed.shares } } : {}),
        items: feed.items.map(jsonItem),
    }, null, 1);
}

// ---- RSS ----

export function escapeXml(s: string): string {
    return stripXmlInvalid(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function el(name: string, content: string | undefined, attrs: Record<string, string | number | boolean> = {}): string {
    const a = Object.entries(attrs).map(([k, v]) => ` ${k}="${escapeXml(String(v))}"`).join('');
    return content === undefined ? `<${name}${a}/>` : `<${name}${a}>${escapeXml(content)}</${name}>`;
}

function rssItem(view: ItemView): string {
    const item = view.item;
    const ref = view.inReplyTo?.('xml');
    const flags = Object.entries(commenting(view));
    const lines = [
        item.title !== undefined ? el('title', item.title) : '',
        item.url ? el('link', item.url) : '',
        el('guid', item.id, { isPermaLink: 'false' }),
        el('pubDate', new Date(item.date_published).toUTCString()),
        item.authors?.[0] ? el('dc:creator', item.authors[0].name) : '',
        el('description', itemHtml(view, ref)),
        item._source?.markdown ? el('source:markdown', item._source.markdown) : '',
        item._source?.accounts?.socialspec ? el('source:account', item._source.accounts.socialspec, { service: 'socialspec' }) : '',
        ref ? el('source:inReplyTo', ref.value, inReplyToFields(ref)) : '',
        view.comments ? el('source:comments', undefined, { count: view.comments.count, feedUrl: view.comments.feedUrl('xml') }) : '',
        flags.length ? `<rm:commenting>${flags.map(([k, v]) => el('rm:' + k, String(v))).join('')}</rm:commenting>` : '',
        view.mention ? el('rm:mention', undefined, { republish: MENTION_REPUBLISH }) : '',
        ...rssReactions(view.reactions),
    ];
    return `<item>\n${lines.filter(Boolean).map(l => '  ' + l).join('\n')}\n</item>`;
}

// RFC-16 counts: one rm:reaction per emoji.
const rssReactions = (counts: Record<string, number> | undefined) =>
    Object.entries(counts ?? {}).map(([emoji, count]) => el('rm:reaction', undefined, { emoji, count }));

export function rssSubmissions(config: Config, space: SpaceConfig, posts = true): string {
    const policy = (type: string, rules: Record<string, string | number | boolean>) => el('rm:policies', undefined, { type, ...rules });
    return ['<rm:submissions>',
        '  ' + el('rm:url', commentUrl(config, space)),
        tosUrl(config, space) ? '  ' + el('rm:tos', tosUrl(config, space)!) : '',
        space.acceptPosts && posts ? '  ' + policy('posts', policies(space.posts)) : '',
        space.acceptComments ? '  ' + policy('comments', policies(space.comments)) : '',
        space.reactions ? '  ' + el('rm:policies', space.reactions.join(''), { type: 'reactions' }) : '',
        space.acceptMentions ? '  ' + policy('mentions', { url: mentionUrl(config, space), republish: MENTION_REPUBLISH }) : '',
        '  ' + el('rm:republish', 'full'),
        '</rm:submissions>'].filter(Boolean).join('\n');
}

// The submissions element alone, for owners of feeds to copy into their feed.
export function renderSubmissionsXml(config: Config, space: SpaceConfig): string {
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        rssSubmissions(config, space).replace('<rm:submissions>', `<rm:submissions xmlns:rm="${RSSMENTION_NS}">`) + '\n';
}

export function renderRss(config: Config, feed: FeedView): string {
    const icon = iconUrl(config, feed.space);
    const channel = [
        el('title', feed.title),
        el('link', feed.url('xml')),
        el('description', feed.description),
        icon ? `<image>${el('url', icon)}${el('title', feed.title)}${el('link', feed.url('xml'))}</image>` : '',
        el('atom:link', undefined, { rel: 'self', href: feed.url('xml'), type: 'application/rss+xml' }),
        el('atom:link', undefined, { rel: 'webmention', href: commentUrl(config, feed.space) }),
        feed.hub ? el('atom:link', undefined, { rel: 'hub', href: feed.hub }) : '',
        // RFC 5005: the feed file links the newest archive, each archive the feed file and the next older archive
        feed.archives ? el('atom:link', undefined, { rel: 'prev-archive', href: feed.archives.newest('xml') }) : '',
        feed.archive ? el('atom:link', undefined, { rel: 'current', href: feed.archive.feed('xml') }) : '',
        feed.archive?.older ? el('atom:link', undefined, { rel: 'prev-archive', href: feed.archive.older('xml') }) : '',
        feed.archive ? '<fh:archive/>' : '',
        feed.space.socialSpec ? el('source:account', '@' + feed.space.socialSpec, { service: 'socialspec' }) : '',
        feed.archive ? '' : rssSubmissions(config, feed.space, !feed.postsHidden),
        ...rssReactions(feed.reactions),
        feed.shares ? el('rm:shares', undefined, { count: feed.shares }) : '',
        ...feed.items.map(rssItem),
    ].filter(Boolean).join('\n');
    return '<?xml version="1.0" encoding="UTF-8"?>\n' +
        `<rss version="2.0" xmlns:source="${SOURCE_NS}" xmlns:rm="${RSSMENTION_NS}" xmlns:atom="http://www.w3.org/2005/Atom" ` +
        'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:fh="http://purl.org/syndication/history/1.0">\n' +
        `<channel>\n${channel}\n</channel>\n</rss>\n`;
}
