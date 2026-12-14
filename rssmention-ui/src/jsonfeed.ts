// JSON Feed 1.1 (https://www.jsonfeed.org/version/1.1/) with the extensions rssmention writes:
// _source (RFC-1: markdown, accounts, inReplyTo, comments), _commenting and _submissions (RFC-4),
// _mention (rssmention), _archive (RFC-13), _reactions (RFC-16). Items become the Post objects that postviewer
// (bigwide-net/lib) renders.
import { renderMarkdown } from '@lib/postviewer/src/markdown';
import type { ExternalScript, Post, PostInReplyTo } from '@lib/postviewer/src/types';

export interface JsonFeedAuthor {
    name?: string;
    url?: string;
    avatar?: string;
}

export interface JsonFeedAttachment {
    url?: string;
    mime_type?: string;
    title?: string;
    size_in_bytes?: number;
    duration_in_seconds?: number;
}

/** source:comments (RFC-1): the feed of an item's direct replies. `count`: direct replies,
 *  `total`: replies at all levels (rssmention gives it for posts only). */
export interface SourceComments {
    feedUrl?: string;
    count?: number;
    total?: number;
}

export interface JsonFeedItem {
    id?: string | number;
    url?: string;
    external_url?: string;
    title?: string;
    content_html?: string;
    content_text?: string;
    summary?: string;
    image?: string;
    banner_image?: string;
    date_published?: string;
    date_modified?: string;
    authors?: JsonFeedAuthor[];
    author?: JsonFeedAuthor;
    tags?: string[];
    attachments?: JsonFeedAttachment[];
    _image?: {alt?: string};
    _source?: {
        inReplyTo?: string | {value?: string, isPermaLink?: boolean, feedUrl?: string, feedTitle?: string},
        markdown?: string,
        accounts?: Record<string, unknown>,
        comments?: SourceComments,
    };
    _commenting?: {allowComments?: boolean, notifyReplies?: boolean};
    _mention?: {republish?: string};
    _archive?: {index?: number};
    /** RFC-16: emoji -> number of reactions, in the order to show. */
    _reactions?: Record<string, unknown>;
}

/** RFC-4 submission policies of one kind (posts or comments), as far as the UI uses them. */
export interface Policies {
    title?: 'none' | 'optional' | 'required';
    maxDepth?: number;
    allowEdit?: boolean;
    allowDelete?: boolean;
    requireSocialSpec?: boolean;
}

/** RFC-4 _submissions: where and how to post. */
export interface Submissions {
    url?: string;
    tos?: string;
    /** reactions: RFC-16, the allowed emoji as one string. */
    policies?: {posts?: Policies, comments?: Policies, mentions?: {url?: string}, reactions?: unknown};
}

export interface JsonFeed {
    version: string;
    title?: string;
    description?: string;
    home_page_url?: string;
    feed_url?: string;
    next_url?: string;
    icon?: string;
    favicon?: string;
    authors?: JsonFeedAuthor[];
    language?: string;
    items: JsonFeedItem[];
    _submissions?: Submissions;
    _archive?: {archive_url?: string, archive_template?: string, archive_size?: number, updates_url?: string, number?: number};
}

export const str = (v: unknown): string | undefined => typeof v == 'string' && v.trim() ? v.trim() : undefined;
const count = (v: unknown): number | undefined => Number.isInteger(v) && (v as number) >= 0 ? v as number : undefined;

/** The JSON Feed in `text`, or undefined if it is none (JSON Feed 1.0 and 1.1). */
export function parseJsonFeed(text: string): JsonFeed | undefined {
    try {
        const json = JSON.parse(text);
        return typeof json?.version == 'string' && json.version.startsWith('https://jsonfeed.org/version/1') && Array.isArray(json.items)
            ? {...json, items: json.items.filter((i: unknown) => i && typeof i == 'object')} : undefined;
    } catch {
        return undefined;
    }
}

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]!);

/** The class of inReplyTo's fallback HTML (RFC-1 "Fallback HTML", RFC-8): the "In reply to …" line that
 *  replies start with, for readers without inReplyTo. */
export const REPLY_FALLBACK_CLASS = 'without-extension-source-inreplyto';

/** `html` without the elements that have the class REPLY_FALLBACK_CLASS, and their content. Every view
 *  shows an item in its thread (a post on its board, a comment below what it answers), so it supports
 *  inReplyTo and removes the fallback before rendering the body or deriving anything from it (RFC-8).
 *  classList, not a selector: in the quirks mode of a parsed fragment, class selectors ignore case. */
export function withoutReplyFallback(html: string): string {
    if (!html.includes(REPLY_FALLBACK_CLASS))
        return html;
    const template = document.createElement('template'); // inert: nothing loads or runs
    template.innerHTML = html;
    template.content.querySelectorAll('[class]').forEach(e => e.classList.contains(REPLY_FALLBACK_CLASS) && e.remove());
    return template.innerHTML;
}

/** content_text as HTML: paragraphs at blank lines, line breaks inside them. */
export const textToHtml = (text: string) =>
    text.trim().split(/\n\s*\n/).map(p => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`).join('');

function markdownToHtml(markdown: string, base: string): string {
    const div = document.createElement('div');
    div.appendChild(renderMarkdown(markdown, base));
    return div.innerHTML;
}

/** The vendor scripts that the embeds in a post body need (RFC-2, Script embeds). */
const EMBED_MARKERS: [RegExp, ExternalScript][] = [
    [/class=["'][^"']*\btwitter-tweet\b/, 'x-widget'],
    [/class=["'][^"']*\btiktok-embed\b/, 'tiktok-embed'],
    [/class=["'][^"']*\binstagram-media\b/, 'instagram-embed'],
    [/class=["'][^"']*\btext-post-media\b/, 'threads-embed'],
    [/class=["'][^"']*\breddit-(embed-bq|card)\b/, 'reddit-embed'],
    [/data-bluesky-uri=/, 'bluesky-embed'],
];

export const embedScripts = (html: string): ExternalScript[] =>
    EMBED_MARKERS.filter(([re]) => re.test(html)).map(([, script]) => script);

function inReplyTo(v: NonNullable<JsonFeedItem['_source']>['inReplyTo']): PostInReplyTo | undefined {
    const value = str(typeof v == 'string' ? v : v?.value);
    if (!value)
        return undefined;
    const o = typeof v == 'object' ? v : undefined;
    return {value, isPermalink: o?.isPermaLink != false && /^https?:\/\//i.test(value), feedUrl: str(o?.feedUrl), feedTitle: str(o?.feedTitle)};
}

const kindOf = (a: JsonFeedAttachment) => a.mime_type?.split('/')[0].toLowerCase();

/** The item's attachments that have a URL. */
export const itemAttachments = (item: JsonFeedItem): JsonFeedAttachment[] =>
    (Array.isArray(item.attachments) ? item.attachments : []).filter(a => str(a?.url));

/** The item's author: name, home page and SocialSpec handle (RFC-1 accounts, without the '@'). */
export function itemAuthor(item: JsonFeedItem): {name?: string, url?: string, handle?: string} {
    const authors = Array.isArray(item.authors) ? item.authors : item.author ? [item.author] : [];
    const author = authors.find(a => str(a?.name));
    const accounts = item._source?.accounts && typeof item._source.accounts == 'object' ? item._source.accounts : {};
    const handle = str(accounts.socialspec)?.replace(/^@/, '');
    return {
        name: str(author?.name),
        url: /^https?:\/\//i.test(str(author?.url) ?? '') ? str(author?.url) : undefined,
        handle: handle && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(handle) ? handle.toLowerCase() : undefined,
    };
}

/** The body as HTML: content_html (without the inReplyTo fallback), else the Markdown of _source.markdown
 *  (RFC-1), else content_text. Relative URLs are resolved against `base`. Not sanitized: postviewer does
 *  that when it renders. */
export function itemHtml(item: JsonFeedItem, base: string): string {
    const markdown = str(item._source?.markdown);
    return typeof item.content_html == 'string' ? withoutReplyFallback(item.content_html)
        : markdown ? markdownToHtml(markdown, base)
        : typeof item.content_text == 'string' ? textToHtml(item.content_text) : '';
}

/** A JSON Feed item as a Post of postviewer. */
export function toPost(item: JsonFeedItem, base: string): Post {
    const description = itemHtml(item, base);
    const attachments = itemAttachments(item);
    const media = attachments.find(a => kindOf(a) == 'audio' || kindOf(a) == 'video');
    const image = str(item.image) ?? attachments.find(a => kindOf(a) == 'image')?.url;
    return {
        title: str(item.title),
        link: str(item.url) ?? str(item.external_url),
        description,
        pubDate: str(item.date_published) ?? str(item.date_modified),
        author: itemAuthor(item).name,
        imageUrl: image,
        imageAlt: str(item._image?.alt),
        mediaUrl: media?.url,
        mediaType: media?.mime_type,
        inReplyTo: inReplyTo(item._source?.inReplyTo),
        externalScripts: embedScripts(description),
    };
}

/** An item's id as a string, for #fragments and de-duplication. */
export const itemId = (item: JsonFeedItem) => item.id != undefined && String(item.id) ? String(item.id) : undefined;

/** The item's tags, cleaned up. */
export const itemTags = (item: JsonFeedItem) =>
    (Array.isArray(item.tags) ? item.tags : []).map(str).filter((t): t is string => !!t);

/** The item's replies feed (source:comments), with the counts the feed gives. */
export function itemComments(item: JsonFeedItem): SourceComments {
    const c = item._source?.comments && typeof item._source.comments == 'object' ? item._source.comments : {};
    const feedUrl = str(c.feedUrl);
    return {feedUrl: feedUrl && /^https?:\/\//i.test(feedUrl) ? feedUrl : undefined, count: count(c.count), total: count(c.total)};
}

/** The number of replies to show for an item: all levels if the feed says, else the direct ones. */
export function replyTotal(item: JsonFeedItem): number | undefined {
    const {count, total} = itemComments(item);
    return total != undefined && (count == undefined || total >= count) ? total : count;
}

/** Whether the item accepts replies (RFC-4 allowComments, true unless it says false). */
export const allowsComments = (item: JsonFeedItem) => item._commenting?.allowComments != false;

export const isMention = (item: JsonFeedItem) => !!item._mention && typeof item._mention == 'object';

export function itemDate(item: JsonFeedItem): Date | undefined {
    const d = new Date(item.date_published ?? item.date_modified ?? '');
    return isNaN(d.getTime()) ? undefined : d;
}

/** The body as plain text, for excerpts. DOMParser documents are inert: nothing loads or runs. */
export function itemText(item: JsonFeedItem): string {
    const markdown = str(item._source?.markdown);
    if (typeof item.content_html != 'string' && markdown)
        return markdown.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[#>*_`~|]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (typeof item.content_html == 'string') {
        const doc = new DOMParser().parseFromString(withoutReplyFallback(item.content_html), 'text/html');
        doc.querySelectorAll('script, style, template').forEach(e => e.remove());
        doc.querySelectorAll('p, div, li, br, h1, h2, h3, h4, h5, h6, blockquote, pre, tr').forEach(e => e.after(' '));
        return (doc.body.textContent ?? '').replace(/\s+/g, ' ').trim();
    }
    return (str(item.content_text) ?? str(item.summary) ?? '').replace(/\s+/g, ' ');
}

/** The first `max` characters of `text`, cut at a word. */
export function excerpt(text: string, max: number): string {
    if (text.length <= max)
        return text;
    const cut = text.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/, '') + '…';
}

/* ---------- Attachments ---------- */

/** 3725 → "1:02:05", 95 → "1:35". */
export function formatDuration(seconds: number): string {
    const s = Math.round(seconds);
    const mm = String(Math.floor(s / 60) % 60), ss = String(s % 60).padStart(2, '0');
    return s >= 3600 ? `${Math.floor(s / 3600)}:${mm.padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

/** 43200000 → "41 MB". */
export function formatSize(bytes: number): string {
    const units = ['bytes', 'KB', 'MB', 'GB'];
    let n = bytes, u = 0;
    for (; n >= 1024 && u < units.length - 1; u++)
        n /= 1024;
    return `${u && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

/** The file's name in its URL, decoded. */
export function fileName(url: string): string {
    try {
        return decodeURIComponent(new URL(url).pathname.split('/').pop() || url);
    } catch {
        return url;
    }
}

/** "6:00 · 47 KB" without the parts that are missing. */
export function attachmentDetails(a: JsonFeedAttachment): string[] {
    return [
        typeof a.duration_in_seconds == 'number' && a.duration_in_seconds > 0 ? formatDuration(a.duration_in_seconds) : '',
        /\.([a-z0-9]{1,5})$/i.exec(fileName(a.url ?? ''))?.[1].toUpperCase() ?? '',
        typeof a.size_in_bytes == 'number' && a.size_in_bytes > 0 ? formatSize(a.size_in_bytes) : '',
    ].filter(Boolean);
}
