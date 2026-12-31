// Asynchronous processing of accepted webmentions: fetch the source, validate, moderate, then publish or
// put into the moderation queue, where moderators approve or reject it.
import { allowsChange, getConfig, isModerator, SpaceConfig, SubmissionRules } from './config';
import { decodeEntities, escapeHtml, MAX_TITLE_LENGTH, MAX_URL_LENGTH, processContent, processTitle } from './content';
import { decryptSource, EncryptionError, privateFailure } from './encrypted';
import { FeedParseError, findSourceItem, parseFeed, SourceFeed, SourceItem } from './feed-parse';
import { fetchFeed } from './fetch';
import { depthOf, parentGuidOf, postGuidOf } from './ids';
import { log as rootLog } from './log';
import { autoApproves, ModeratedSubmission, ModerationRating, rateSubmission } from './moderation';
import { notifyPublished } from './notify';
import { classifySubmission, matchReaction } from './reactions';
import { hasAccess } from './restricted';
import { cleanLine, httpUrl, MAX_FAILED_CONTENT_LENGTH, MAX_FAILURE_TEXT_LENGTH, MAX_NAME_LENGTH, quote, truncate } from './sanitize';
import { time } from './server-common';
import { count } from './stats';
import { setStatus } from './status';
import {
    addFailedComment, addFailedMention, addPublishedComment, addPublishedMention, appendToLog, deleteComment, deleteMention, deletePost,
    findComment, findPending, findPublishedPost, isDeleted, isReview, putInQueue, putReviewInQueue, readPostMeta, removeFromQueue, removeReactionOf, SentMention, setReaction, setSource,
    SOURCE_ABOUT, StoredItem, updateComment, updateMention, updatePublishedPost, withGroupLock, writePostMeta,
    SHARE_LIMIT,
} from './storage';
import { encodeGuid, itemUrl, normalizeFeedRef, sourceFeeds, withoutFragment } from './urls';

// A submitted item's pubDate is republished if it is at most this far from the submission time.
export const PUBDATE_TOLERANCE_MS = 30 * 60 * 1000;
// Pages of a paged feed (next_url, atom:link rel="next") that are searched for an item, including the first.
export const MAX_FEED_PAGES = 10;
// Characters of a mention's text that are given to the moderation.
const MENTION_MODERATION_TEXT = 2000;

export interface Submission {
    space: SpaceConfig;
    guid: string;
    source: string;
    target: string;
    // true if the source was submitted before: the published item is updated or deleted
    update: boolean;
    // sent to the mention endpoint
    mention?: boolean;
    // the source waits in the moderation queue: the resubmission replaces it there
    queued?: boolean;
    // the key of an encrypted source (Encrypted Submissions): only in memory, until the submission is processed
    key?: string;
}

export interface Failure {
    code: string;
    text: string;
}

export const processorDeps = { fetchFeed, rate: rateSubmission };

const log = rootLog.sub('processor');

const TOO_LATE_TO_DELETE = 'It is too late to delete this; it stays published';

export function rulesFor(space: SpaceConfig, guid: string): SubmissionRules {
    return parentGuidOf(guid) ? space.comments : space.posts;
}

function kindOf(guid: string): 'Post' | 'Comment' {
    return parentGuidOf(guid) ? 'Comment' : 'Post';
}

function fragmentOf(source: string): string | undefined {
    const hash = new URL(source).hash.replace(/^#/, '');
    if (!hash) return undefined;
    try {
        return decodeURIComponent(hash);
    } catch {
        return hash;
    }
}

export function choosePubDate(itemDate: Date | undefined, submittedAt: Date): Date {
    if (itemDate && Math.abs(itemDate.getTime() - submittedAt.getTime()) <= PUBDATE_TOLERANCE_MS) return itemDate;
    return submittedAt;
}

// The socialspec account if it is hosted on the source feed's host (proof that the user wrote it).
export function verifySocialSpec(account: string | undefined, source: string): { account?: string, failure?: 'missing' | 'mismatch' } {
    if (!account) return { failure: 'missing' };
    const host = account.trim().replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) return { failure: 'mismatch' };
    return host == new URL(source).hostname.toLowerCase() ? { account: '@' + host } : { failure: 'mismatch' };
}

type PageSearch = { item: SourceItem } | { item?: undefined, complete: boolean };

/**
 * Searches a paged feed for an item, starting with the already fetched first page. Follows next links
 * on the same host, never a page twice, at most MAX_FEED_PAGES pages. `complete` is false if the
 * search gave up before the end of the chain (which must never be taken as a delete).
 */
export async function searchPages(firstUrl: string, first: SourceFeed, match: (feed: SourceFeed) => SourceItem | undefined): Promise<PageSearch> {
    const start = new URL(firstUrl);
    start.hash = '';
    const seen = new Set([start.href]);
    let feed = first, base = start.href;
    for (let pages = 1; ; pages++) {
        const item = match(feed);
        if (item) return { item };
        if (!feed.next) return { complete: true };
        if (pages >= MAX_FEED_PAGES) return { complete: false };
        let next: URL;
        try {
            next = new URL(feed.next, base);
        } catch {
            return { complete: false };
        }
        next.hash = '';
        if ((next.protocol != 'http:' && next.protocol != 'https:') || next.hostname != start.hostname || seen.has(next.href))
            return { complete: false };
        seen.add(next.href);
        base = next.href;
        try {
            const res = await processorDeps.fetchFeed(next.href);
            if (res.status < 200 || res.status >= 300) return { complete: false };
            feed = parseFeed(res.body);
        } catch {
            return { complete: false };
        }
    }
}

// Validates the source item as a comment against the target and the rules. Returns the item to publish.
export function buildItem(space: SpaceConfig, sub: Submission, src: SourceItem, submittedAt: Date): { item: StoredItem, failure?: Failure } {
    const rules = rulesFor(space, sub.guid);
    const kind = kindOf(sub.guid);
    // The link is optional: one that isn't an absolute http(s) URL of sensible length is dropped.
    // The address of an encrypted source is never published.
    const link = httpUrl(src.url, MAX_URL_LENGTH);
    const url = sub.key && link && withoutFragment(link) == withoutFragment(sub.source) ? undefined : link;
    const item: StoredItem = {
        id: sub.guid,
        ...(url ? { url } : {}),
        ...(src.title ? { title: src.title } : {}),
        content_html: src.html ?? '',
        date_published: choosePubDate(src.pubDate, submittedAt).toISOString(),
        authors: [{ name: cleanLine(src.authorName ?? '', MAX_NAME_LENGTH) || 'Anonymous' }],
        _source: { about: SOURCE_ABOUT, ...(src.markdown ? { markdown: src.markdown } : {}) },
        _rssmention: {
            kind: parentGuidOf(sub.guid) ? 'comment' : 'post',
            source: sub.source,
            target: sub.target,
            submittedAt: submittedAt.toISOString(),
            ...(sub.update ? { edit: true } : {}),
            ...(sub.key ? { encrypted: true as const } : {}),
            ...(src.allowComments !== undefined ? { allowComments: src.allowComments } : {}),
            ...(src.notifyReplies === false ? { notifyReplies: false as const } : {}),
        },
    };
    const failed = (code: string, text: string) => ({ item, failure: { code, text } });

    if (!src.inReplyTo)
        return failed('in-reply-to-missing', `The ${kind.toLowerCase()} has no inReplyTo (source:inReplyTo / _source.inReplyTo)`);
    if (normalizeFeedRef(getConfig(), src.inReplyTo, space) != normalizeFeedRef(getConfig(), sub.target, space))
        return failed('in-reply-to-mismatch', `inReplyTo (${quote(src.inReplyTo)}) does not match the target (${quote(sub.target)})`);

    const title = processTitle(src.title, rules.title, kind);
    if (!title.ok) return failed(title.code, title.text);

    const social = verifySocialSpec(src.socialSpec, sub.source);
    if (rules.requireSocialSpec && social.failure == 'missing')
        return failed('socialspec-missing', 'A socialspec account (source:account service="socialspec") is required');
    if (rules.requireSocialSpec && social.failure == 'mismatch')
        return failed('socialspec-mismatch', `The socialspec account ${quote(src.socialSpec)} must have the host name of the source feed (${new URL(sub.source).hostname})`);
    if (social.account) item._source!.accounts = { socialspec: social.account };

    const content = processContent({ markdown: src.markdown, html: src.html, text: src.text }, rules, kind);
    if (!content.ok) return failed(content.code, content.text);
    item.content_html = content.html;
    if (title.title) item.title = title.title;
    else delete item.title;
    return { item };
}

// The post a mention refers to: its guid in the feed and its link, as stored in the post metadata.
export interface MentionedPost {
    external: string;
    url?: string;
}

// True if the text contains the URL (as link or plain text). HTML entities are decoded first.
function containsUrl(haystack: string, url: string): boolean {
    return haystack.includes(url) || haystack.includes(encodeURI(url));
}

/**
 * Validates the source item as a mention of a post: it must have a link to itself on the source's host,
 * and reference the post with inReplyTo or by containing the post's URL. Mentions are republished as a
 * link only (republish: link): title, link, author and date, no content.
 */
export function buildMention(space: SpaceConfig, sub: Submission, src: SourceItem, submittedAt: Date, post: MentionedPost): { item: StoredItem, failure?: Failure } {
    const title = cleanLine(src.title ?? '', MAX_TITLE_LENGTH) || undefined;
    const url = httpUrl(src.url, MAX_URL_LENGTH);
    const item: StoredItem = {
        id: sub.guid,
        ...(url ? { url } : {}),
        ...(title ? { title } : {}),
        content_html: '',
        date_published: choosePubDate(src.pubDate, submittedAt).toISOString(),
        authors: [{ name: cleanLine(src.authorName ?? '', MAX_NAME_LENGTH) || 'Anonymous' }],
        _source: { about: SOURCE_ABOUT },
        _rssmention: {
            kind: 'mention',
            source: sub.source,
            target: sub.target,
            submittedAt: submittedAt.toISOString(),
            ...(sub.update ? { edit: true } : {}),
        },
    };
    const failed = (code: string, text: string) => ({ item, failure: { code, text } });

    if (!src.url)
        return failed('link-missing', 'A mention must have a link to the mentioning post (link / url)');
    let link: URL;
    try {
        link = new URL(src.url);
    } catch {
        return failed('invalid-url', 'The link of the mention is not a valid URL');
    }
    if (link.protocol != 'http:' && link.protocol != 'https:')
        return failed('invalid-url', 'The link of the mention must be a http(s) URL');
    if (src.url.length > MAX_URL_LENGTH)
        return failed('url-too-long', `The link of the mention exceeds ${MAX_URL_LENGTH} characters`);
    if (link.hostname.toLowerCase() != new URL(sub.source).hostname.toLowerCase())
        return failed('link-mismatch', `The link of the mention must be on the host of the source feed (${new URL(sub.source).hostname})`);

    const repliesTo = src.inReplyTo && normalizeFeedRef(getConfig(), src.inReplyTo, space) == normalizeFeedRef(getConfig(), sub.target, space);
    if (!repliesTo) {
        const haystack = [src.html ? decodeEntities(src.html) : '', src.markdown ?? '', src.text ?? ''].join('\n');
        const refs = [...(post.url ? [post.url] : []), ...space.feeds!.flatMap(f => [`${f}#${post.external}`, `${f}#${encodeGuid(post.external)}`])];
        if (!refs.some(ref => containsUrl(haystack, ref)))
            return failed('mention-missing', `The item neither replies to the post (inReplyTo) nor links to it${post.url ? ` (${post.url})` : ''}`);
    }

    const social = verifySocialSpec(src.socialSpec, sub.source);
    if (social.account) item._source!.accounts = { socialspec: social.account };
    item.content_html = `<p><a href="${escapeHtml(url!)}">${escapeHtml(title ?? url!)}</a></p>`;
    return { item };
}

// The text of a mention for moderation: title and the beginning of the text, without markup.
function mentionModerationText(item: StoredItem, src: SourceItem): string {
    const text = src.markdown ?? src.text ?? decodeEntities((src.html ?? '').replace(/<[^>]*>/g, ' '));
    return [item.title, item.url, text.replace(/\s+/g, ' ').trim().substring(0, MENTION_MODERATION_TEXT)].filter(Boolean).join('\n\n');
}

// Whether the author of a valid submission has access to a restricted proxy. The host of the source is the author's domain.
// Checked last (Restricted Feeds): otherwise, anybody could find out who has access by sending in other people's feeds.
async function checkAccess(space: SpaceConfig, source: string): Promise<Failure | undefined> {
    try {
        return await hasAccess(space, new URL(source).hostname) ? undefined
            : { code: 'restricted', text: `Only some domains have access to ${space.name}` };
    } catch (err: any) {
        return { code: 'access-check-failed', text: err.message };
    }
}

/**
 * Finds a post of a feedComments space in its feed (following pagination). The feeds are tried in order
 * until one can be read. Returns the post's feed item and the feed file, or a failure if the post does
 * not exist or is closed.
 */
export async function checkFeedPost(space: SpaceConfig, externalGuid: string): Promise<{ item: SourceItem, feed: SourceFeed } | { failure: Failure }> {
    let lastProblem = 'The feed could not be read';
    // Anybody may see the failure: it must not tell where the source of a restricted proxy is.
    const problem = (text: string) => { if (!space.proxy?.restricted) lastProblem = text; };
    for (const feedUrl of sourceFeeds(space)) {
        let feed;
        try {
            const res = await processorDeps.fetchFeed(feedUrl);
            if (res.status < 200 || res.status >= 300) {
                problem(`The feed ${feedUrl} returned HTTP ${res.status}`);
                continue;
            }
            feed = parseFeed(res.body);
        } catch (err: any) {
            problem(`The feed ${feedUrl} could not be read: ${err.message}`);
            continue;
        }
        const found = await searchPages(feedUrl, feed, f => f.items.find(i => i.guid == externalGuid));
        if (!found.item) {
            if (!found.complete) return { failure: { code: 'target-unavailable', text: 'The target post could not be found in the feed or its first pages' } };
            return { failure: { code: 'target-gone', text: 'The target post does not exist in its feed' } };
        }
        if (found.item.allowComments === false) return { failure: { code: 'comments-disabled', text: 'Comments are disabled for this post' } };
        return { item: found.item, feed };
    }
    return { failure: { code: 'target-unavailable', text: lastProblem } };
}

/**
 * Finds a post of a feedComments space in an archive of its feed (JSON Feed Archives, or RFC 5005 in RSS): the
 * archive must name one of the space's feeds, on its own host, as its feed file (updates_url, current).
 */
export async function checkArchivePost(space: SpaceConfig, archiveUrl: string, externalGuid: string): Promise<{ item: SourceItem, feed: SourceFeed } | { failure: Failure }> {
    let feed;
    try {
        const res = await processorDeps.fetchFeed(archiveUrl);
        if (res.status < 200 || res.status >= 300)
            return { failure: { code: 'target-unavailable', text: `The archive ${archiveUrl} returned HTTP ${res.status}` } };
        feed = parseFeed(res.body);
    } catch (err: any) {
        return { failure: { code: 'target-unavailable', text: `The archive ${archiveUrl} could not be read: ${err.message}` } };
    }
    let updates: URL | undefined;
    try {
        updates = feed.updatesUrl ? new URL(feed.updatesUrl) : undefined;
    } catch {
        // not a URL: not an archive of the feed
    }
    if (updates) updates.hash = '';
    if (!updates || updates.host != new URL(archiveUrl).host || !space.feeds!.includes(updates.href))
        return { failure: { code: 'target-unavailable', text: `${archiveUrl} is not an archive of ${space.feeds![0]}` } };
    const item = feed.items.find(i => i.guid == externalGuid);
    if (!item) return { failure: { code: 'target-gone', text: 'The target post does not exist in the archive' } };
    if (item.allowComments === false) return { failure: { code: 'comments-disabled', text: 'Comments are disabled for this post' } };
    return { item, feed };
}

/**
 * Checks whether a new comment may still be added (the post or comment may have changed since acceptance). With
 * `reaction`, only what applies to reactions too: the target exists and allows comments.
 */
export async function checkCommentAllowed(space: SpaceConfig, parentGuid: string, reaction = false): Promise<Failure | undefined> {
    if (!space.acceptComments && !reaction) return { code: 'comments-disabled', text: 'This feed does not accept comments' };
    const meta = await readPostMeta(space.path, postGuidOf(parentGuid));
    if (!meta) return { code: 'target-gone', text: 'The post does not exist (anymore)' };
    if (parentGuid != meta.guid) {
        const comment = await findComment(space.path, parentGuid);
        if (!comment) return { code: 'target-gone', text: 'The comment does not exist (anymore)' };
        if (isDeleted(comment)) return { code: 'target-gone', text: 'The comment was deleted' };
    }
    if (!meta.allowComments) return { code: 'comments-disabled', text: 'Comments are disabled for this post' };
    if (reaction) return undefined;
    if (depthOf(parentGuid) + 1 > space.comments.maxDepth)
        return { code: 'max-depth', text: `Comments can be nested at most ${space.comments.maxDepth} levels deep` };
    if (meta.total >= space.comments.commentLimit)
        return { code: 'comment-limit', text: `The post has reached its limit of ${space.comments.commentLimit} comments` };
    return undefined;
}

// Checks whether a new mention of the post may still be added.
export async function checkMentionAllowed(space: SpaceConfig, postGuid: string): Promise<Failure | undefined> {
    if (!space.acceptMentions) return { code: 'mentions-disabled', text: 'This feed does not accept mentions' };
    const meta = await readPostMeta(space.path, postGuid);
    if (!meta) return { code: 'target-gone', text: 'The post does not exist (anymore)' };
    if (!meta.allowComments) return { code: 'comments-disabled', text: 'Comments and mentions are disabled for this post' };
    if (meta.sharesCapped || (meta.mentions ?? 0) >= SHARE_LIMIT)
        return { code: 'mention-limit', text: `The post has reached its limit of ${SHARE_LIMIT} mentions` };
    return undefined;
}

// What is kept of a failed submission. Items that failed validation may contain anything the source
// sent (up to the feed size limit), so their content is cut. Items that a moderator rejected passed
// validation and are kept complete.
function boundFailedItem(item: StoredItem, failure: Failure): StoredItem {
    if (failure.code.startsWith('moderation-')) return item;
    const { _source, ...rest } = item;
    return {
        ...rest,
        ...(item.title !== undefined ? { title: truncate(item.title, MAX_TITLE_LENGTH) } : {}),
        content_html: truncate(item.content_html, MAX_FAILED_CONTENT_LENGTH),
        ...(_source ? { _source: { ..._source, ...(_source.markdown !== undefined ? { markdown: truncate(_source.markdown, MAX_FAILED_CONTENT_LENGTH) } : {}) } } : {}),
    };
}

async function recordFailure(space: SpaceConfig, item: StoredItem, fullFailure: Failure): Promise<void> {
    // The text may quote what the source sent (e.g. a JSON parser's message): a clean single line on the public status page.
    const failure = { code: fullFailure.code, text: cleanLine(fullFailure.text, MAX_FAILURE_TEXT_LENGTH) };
    setStatus(space.path, item.id, { status: 'failure', ...failure });
    const failed = { ...boundFailedItem(item, failure), _rssmention: { ...item._rssmention, failure } };
    await withGroupLock(space.path, async () => {
        const parent = parentGuidOf(item.id);
        if (item._rssmention.kind == 'mention') await addFailedMention(space.path, failed);
        else if (parent) await addFailedComment(space.path, parent, failed);
        else await appendToLog(space.path, 'failed', failed);
    });
}

/**
 * Publishes a validated item: adds a new post, comment or mention, or replaces the published version.
 * Must be called inside withGroupLock. Returns the publication date and, for a replaced item, the
 * mentions sent for its previous version, or a failure if the target is gone or full.
 */
export async function publishItem(space: SpaceConfig, item: StoredItem): Promise<{ failure: Failure } | { pubDate: string, previous?: SentMention[] }> {
    const parent = parentGuidOf(item.id);
    const now = time.now().toISOString();
    let pubDate = item.date_published;
    let previous: SentMention[] | undefined;
    const replace = (old: StoredItem) => {
        pubDate = old.date_published;
        previous = old._rssmention.mentioned;
        const index = old._rssmention.index;
        return { ...item, date_published: old.date_published, date_modified: now, ...(index !== undefined ? { _rssmention: { ...item._rssmention, index } } : {}) };
    };
    if (item._rssmention.kind == 'mention') {
        const replaced = await updateMention(space.path, item.id, replace);
        if (!replaced) {
            if (item._rssmention.edit) return { failure: { code: 'target-gone', text: 'The mention has been deleted' } };
            const failure = await checkMentionAllowed(space, postGuidOf(item.id));
            if (failure) return { failure };
            await addPublishedMention(space.path, item);
        }
    } else if (!parent) {
        const replaced = await updatePublishedPost(space.path, item.id, replace);
        if (!replaced) {
            if (item._rssmention.edit) return { failure: { code: 'target-gone', text: 'The post has been deleted' } };
            const archive = await appendToLog(space.path, 'published', item);
            await writePostMeta(space.path, { guid: item.id, archive, allowComments: item._rssmention.allowComments ?? true, counts: {}, total: 0 });
        }
    } else if (isDeleted(await findComment(space.path, item.id)))
        return { failure: { code: 'target-gone', text: 'The comment has been deleted' } };
    else {
        const replaced = await updateComment(space.path, item.id, replace);
        if (!replaced) {
            if (item._rssmention.edit) return { failure: { code: 'target-gone', text: 'The comment has been deleted' } };
            const failure = await checkCommentAllowed(space, parent);
            if (failure) return { failure };
            await addPublishedComment(space.path, item);
            count(space.path, 'published');
        }
    }
    await setSource(space.path, new URL(item._rssmention.source).href, item.id);
    return { pubDate, ...(previous ? { previous } : {}) };
}

// The public URL of a published item: its feed plus #guid; for a group post its JSON Feed archive plus #guid.
export async function publishedItemUrl(space: SpaceConfig, guid: string): Promise<string> {
    const meta = await readPostMeta(space.path, postGuidOf(guid));
    return itemUrl(getConfig(), space, guid, 'json', meta?.external, meta?.archive);
}

// Deletes a published item, and its version that waits in the moderation queue, if any.
async function deleteItem(space: SpaceConfig, guid: string, mention: boolean): Promise<void> {
    await withGroupLock(space.path, async () => {
        await removeFromQueue(space.path, i => i.id == guid);
        if (mention) await deleteMention(space.path, guid);
        else if (parentGuidOf(guid)) await deleteComment(space.path, guid);
        else await deletePost(space.path, guid);
    });
    setStatus(space.path, guid, { status: 'deleted' });
}

// Removes a submission that was never published from the moderation queue, when its source is gone.
async function withdrawQueued(space: SpaceConfig, guid: string): Promise<void> {
    await withGroupLock(space.path, () => removeFromQueue(space.path, i => i.id == guid));
    setStatus(space.path, guid, { status: 'deleted' });
}

// What auto-moderation learns about a submission. `src` is needed for mentions only.
function moderatedSubmission(item: StoredItem, src?: SourceItem): ModeratedSubmission {
    const kind = item._rssmention.kind;
    return {
        kind,
        text: kind == 'mention' && src ? mentionModerationText(item, src) : item._source?.markdown ?? item.content_html,
        ...(item.title ? { title: item.title } : {}),
        ...(item.authors?.[0] ? { author: item.authors[0].name } : {}),
        ...(item._source?.accounts?.socialspec ? { account: item._source.accounts.socialspec } : {}),
        ...(item.url ? { url: item.url } : {}),
    };
}

// Whether the submission comes from a moderator of the space: the author feed's host is the author's domain, as
// for Feed Submissions restricted posts.
const byModerator = (space: SpaceConfig, item: StoredItem) => isModerator(space, new URL(item._rssmention.source).hostname);

// Whether a validated submission is published at once, as the space's moderation mode decides. A moderator's is,
// in every mode, without a rating. Encrypted submissions go to the model only if the space allows it (Encrypted
// Submissions).
async function moderate(space: SpaceConfig, item: StoredItem, src: SourceItem): Promise<{ publish: boolean, rating?: ModerationRating }> {
    const mode = space.moderation.mode;
    if (byModerator(space, item)) return { publish: true };
    if (mode == 'auto') return { publish: true };
    if (mode == 'manual' || item._rssmention.encrypted && !space.moderation.encrypted) return { publish: false };
    const rating = await processorDeps.rate(space, moderatedSubmission(item, src));
    return { publish: autoApproves(space, rating), ...(rating ? { rating } : {}) };
}

// Puts a validated submission into the moderation queue: its status is `pending` (Feed Submissions).
async function queueSubmission(space: SpaceConfig, item: StoredItem): Promise<void> {
    if (!await withGroupLock(space.path, () => putInQueue(space.path, item)))
        return recordFailure(space, item, { code: 'moderation-queue-full', text: 'Too many submissions are waiting for a moderator; please try again later' });
    setStatus(space.path, item.id, { status: 'pending' });
    log.info('Queued {0} for moderation', item.id);
}

/**
 * Publishes a submission without a moderator, instead of an earlier version that waits, and puts it into the queue for
 * review if the space wants that. Returns the failure if the target is gone or full. With `waiting`, that entry of the
 * queue is published, unless it was decided or replaced by now.
 */
async function publishDirectly(space: SpaceConfig, item: StoredItem, waiting?: StoredItem): Promise<Failure | undefined> {
    const isMention = item._rssmention.kind == 'mention';
    const result = await withGroupLock(space.path, async () => {
        if (waiting && !await stillWaits(space, waiting)) return undefined;
        const published = await publishItem(space, item);
        if ('failure' in published) return { published };
        const pubUrl = await publishedItemUrl(space, item.id);
        // An earlier version that waits for a moderator is outdated now.
        await removeFromQueue(space.path, i => i.id == item.id);
        // A moderator's own submission needs no review.
        if (space.moderation.review && !byModerator(space, item)) await putReviewInQueue(space.path, item, pubUrl);
        return { published, pubUrl };
    });
    if (!result) return undefined;
    const { published, pubUrl } = result;
    if ('failure' in published) return published.failure;
    setStatus(space.path, item.id, { status: 'success', pubDate: published.pubDate, pubUrl: pubUrl!, ...(isMention ? { kind: 'mention' } : {}) });
    log.info('Published {0}{1}', item.id, isMention ? ' (mention)' : '');
    if (!isMention) notifyPublished(space, item.id, published.previous);
    return undefined;
}

const stillWaits = async (space: SpaceConfig, item: StoredItem) =>
    (await findPending(space.path, item.id))?._rssmention.submittedAt == item._rssmention.submittedAt;

/**
 * Has the model rate a submission that waits in the queue without a rating, as it is stored there, and publishes it if
 * acceptable. For encrypted ones (Encrypted Submissions), whose source can't be read again without the key.
 */
export async function rateQueued(space: SpaceConfig, guid: string): Promise<void> {
    const waiting = await findPending(space.path, guid);
    const rating = waiting && await processorDeps.rate(space, moderatedSubmission(waiting));
    if (!rating) return;
    const item = { ...waiting, _rssmention: { ...waiting._rssmention, moderation: rating } };
    if (!autoApproves(space, rating)) {
        await withGroupLock(space.path, async () => await stillWaits(space, waiting) && putInQueue(space.path, item));
        return;
    }
    const failure = await publishDirectly(space, item, waiting);
    if (!failure) return;
    await withGroupLock(space.path, () => removeFromQueue(space.path, i => i.id == guid));
    await recordFailure(space, item, failure);
}

export type ModerationOutcome =
    | { status: 'not-found' }
    | { status: 'success', pubDate: string, pubUrl: string }
    | { status: 'failure', failure: Failure };

/**
 * Publishes a submission from the moderation queue. `by` is the moderator's domain, or "admin". The
 * submission fails if its target is gone or full by now.
 */
export async function approveSubmission(space: SpaceConfig, guid: string, by: string): Promise<ModerationOutcome> {
    const result = await withGroupLock(space.path, async () => {
        const queued = await findPending(space.path, guid);
        if (!queued) return undefined;
        await removeFromQueue(space.path, i => i.id == guid);
        const item = { ...queued, _rssmention: { ...queued._rssmention, approvedBy: by } };
        return { item, published: await publishItem(space, item) };
    });
    if (!result) return { status: 'not-found' };
    const { item, published } = result;
    if ('failure' in published) {
        await recordFailure(space, item, published.failure);
        return { status: 'failure', failure: published.failure };
    }
    const isMention = item._rssmention.kind == 'mention';
    const pubUrl = await publishedItemUrl(space, guid);
    setStatus(space.path, guid, { status: 'success', pubDate: published.pubDate, pubUrl, ...(isMention ? { kind: 'mention' as const } : {}) });
    log.info('{0} approved {1}', by, guid);
    if (!isMention) notifyPublished(space, guid, published.previous);
    return { status: 'success', pubDate: published.pubDate, pubUrl };
}

/**
 * Rejects an entry of the moderation queue, and tells its author `reason` on the status page (Feed Submissions
 * `moderation-rejected`). A waiting submission is dropped; a published earlier version stays. A published
 * item under review is removed from the site: a post with all replies to it, a comment as in deleteComment(). Returns false if the entry isn't in
 * the queue.
 */
export async function rejectSubmission(space: SpaceConfig, guid: string, by: string, reason?: string): Promise<boolean> {
    const [entry] = await withGroupLock(space.path, () => removeFromQueue(space.path, i => i.id == guid));
    if (!entry) return false;
    const { reviewUrl, ...internal } = entry._rssmention;
    if (reviewUrl !== undefined) await deleteItem(space, guid, internal.kind == 'mention');
    await recordFailure(space, { ...entry, _rssmention: { ...internal, rejectedBy: by } },
        { code: 'moderation-rejected', text: reason || `A moderator ${reviewUrl !== undefined ? 'removed' : 'rejected'} the submission` });
    log.info('{0} {1} {2}', by, reviewUrl !== undefined ? 'removed' : 'rejected', guid);
    return true;
}

// Dismisses a published item under review: it stays. Returns false if it isn't in the queue.
export async function dismissReview(space: SpaceConfig, guid: string, by: string): Promise<boolean> {
    const removed = await withGroupLock(space.path, () => removeFromQueue(space.path, i => i.id == guid && isReview(i)));
    if (removed.length) log.info('{0} dismissed {1}', by, guid);
    return !!removed.length;
}

// True if a resubmitted post or comment differs from the published one in nothing but notifyReplies.
function sameExceptNotifyReplies(published: StoredItem, item: StoredItem): boolean {
    return published.title == item.title && published.url == item.url && published.content_html == item.content_html
        && published._source?.markdown == item._source?.markdown && published._source?.accounts?.socialspec == item._source?.accounts?.socialspec
        && published.authors?.[0]?.name == item.authors?.[0]?.name && published._rssmention.allowComments == item._rssmention.allowComments
        && !published._rssmention.replacedByAdmin;
}

// Applies the notifyReplies of a resubmission to the published item, without moderation (Feed Submissions).
async function updateNotifyReplies(space: SpaceConfig, published: StoredItem, item: StoredItem): Promise<void> {
    const notifyReplies = item._rssmention.notifyReplies;
    if (published._rssmention.notifyReplies !== notifyReplies) {
        const update = (old: StoredItem): StoredItem => {
            const { notifyReplies: _old, ...internal } = old._rssmention;
            return { ...old, _rssmention: { ...internal, ...(notifyReplies === false ? { notifyReplies } : {}) } };
        };
        await withGroupLock(space.path, () => parentGuidOf(item.id) ? updateComment(space.path, item.id, update) : updatePublishedPost(space.path, item.id, update));
    }
    setStatus(space.path, item.id, { status: 'success', pubDate: published.date_published, pubUrl: await publishedItemUrl(space, item.id) });
    log.info('Updated notifyReplies of {0}', item.id);
}

/**
 * Processes a reaction (`text`, one character) or, with an empty `text`, the removal of the account's reaction
 * to the target. Needs the socialspec account, which is the author: each account has one reaction per item. Reactions
 * are never moderated or republished, and can always be changed and removed.
 */
async function processReaction(space: SpaceConfig, sub: Submission, src: SourceItem, text: string, fail: (failure: Failure) => Promise<void>): Promise<void> {
    const what = text ? 'reaction' : 'removal of a reaction';
    if (!src.inReplyTo)
        return fail({ code: 'in-reply-to-missing', text: `The ${what} has no inReplyTo (source:inReplyTo / _source.inReplyTo)` });
    if (normalizeFeedRef(getConfig(), src.inReplyTo, space) != normalizeFeedRef(getConfig(), sub.target, space))
        return fail({ code: 'in-reply-to-mismatch', text: `inReplyTo (${quote(src.inReplyTo)}) does not match the target (${quote(sub.target)})` });
    const { account, failure } = verifySocialSpec(src.socialSpec, sub.source);
    if (failure == 'missing')
        return fail({ code: 'socialspec-missing', text: `A ${what} requires a socialspec account (source:account service="socialspec")` });
    if (failure)
        return fail({ code: 'socialspec-mismatch', text: `The socialspec account ${quote(src.socialSpec)} must have the host name of the source feed (${new URL(sub.source).hostname})` });
    const emoji = text ? matchReaction(space.reactions!, text) : undefined;
    if (text && !emoji)
        return fail({ code: 'reaction-not-allowed', text: `${quote(text)} is not a reaction of this feed: ${space.reactions!.join(' ')}` });
    const denied = await checkAccess(space, sub.source);
    if (denied) return fail(denied);
    const target = parentGuidOf(sub.guid)!;
    const source = new URL(sub.source).href;
    const rejected = await withGroupLock(space.path, async () => {
        const rejected = await checkCommentAllowed(space, target, true);
        if (rejected) return rejected;
        // A comment that waited for a moderator is a reaction now.
        if (sub.queued) await removeFromQueue(space.path, i => i.id == sub.guid);
        await setReaction(space.path, target, account!, emoji ? { emoji, guid: sub.guid, source, date: time.now().toISOString() } : undefined);
        await setSource(space.path, source, sub.guid);
    });
    if (rejected) return fail(rejected);
    setStatus(space.path, sub.guid, emoji ? { status: 'success', reaction: emoji } : { status: 'deleted' });
    log.info('{0} of {1} to {2}: {3}', emoji ? 'Reaction' : 'Removed reaction', account, target, emoji ?? '-');
}

// The source of a reaction is gone: the reaction it set is removed, if it is still the account's.
async function withdrawReaction(space: SpaceConfig, guid: string): Promise<void> {
    await withGroupLock(space.path, async () => {
        await removeReactionOf(space.path, guid);
        await removeFromQueue(space.path, i => i.id == guid);
    });
    setStatus(space.path, guid, { status: 'deleted' });
}

// Validates the source item as a mention (sent to the mention endpoint) or as a post or comment.
async function classify(space: SpaceConfig, sub: Submission, src: SourceItem, submittedAt: Date): Promise<{ item: StoredItem, failure?: Failure }> {
    if (!sub.mention) return buildItem(space, sub, src, submittedAt);
    const meta = await readPostMeta(space.path, parentGuidOf(sub.guid)!);
    return buildMention(space, sub, src, submittedAt, { external: meta?.external ?? '', url: meta?.externalUrl });
}

export async function processSubmission(submission: Submission): Promise<void> {
    let sub = submission;
    const space = sub.space;
    const rules = rulesFor(space, sub.guid);
    // Mentions can always be updated and deleted, like webmentions in general.
    const submittedAt = time.now();
    const published = !sub.update || sub.mention ? undefined
        : parentGuidOf(sub.guid) ? await findComment(space.path, sub.guid) : await findPublishedPost(space.path, sub.guid);
    const mayDelete = sub.mention || allowsChange(rules.allowDelete, published?.date_published, submittedAt);
    const mayEdit = sub.mention || allowsChange(rules.allowEdit, published?.date_published, submittedAt);
    const placeholder: StoredItem = {
        id: sub.guid, content_html: '', date_published: submittedAt.toISOString(),
        _rssmention: {
            kind: sub.mention ? 'mention' : parentGuidOf(sub.guid) ? 'comment' : 'post',
            source: sub.source, target: sub.target, submittedAt: submittedAt.toISOString(), ...(sub.update ? { edit: true } : {}),
            ...(sub.key ? { encrypted: true } : {}),
        },
    };
    // An unreadable source changes nothing, nor does a failed access check: the version that waits in the moderation queue stays.
    const fail = async (failure: Failure, item = placeholder, unreadable = false) => {
        if (sub.queued && !unreadable && failure.code != 'access-check-failed') await withGroupLock(space.path, () => removeFromQueue(space.path, i => i.id == sub.guid));
        return recordFailure(space, item, sub.key ? privateFailure(failure) : failure);
    };
    log.info('Processing {0} from {1}', sub.guid, sub.source);
    // A known source with a reply guid but no published comment set a reaction: only reactions have such guids.
    const reactionSource = sub.update && !sub.mention && !!parentGuidOf(sub.guid) && !published;

    let res;
    try {
        res = await processorDeps.fetchFeed(sub.source);
    } catch (err: any) {
        return fail({ code: 'fetch-failed', text: sub.key ? 'The source could not be fetched' : err.message }, placeholder, true);
    }
    // Only a 410 deletes; a 404 or any other error changes nothing (Feed Submissions "Edits and deletes"). Mentions
    // keep Mentions' rule, under which a 404 withdraws them too.
    const gone = res.status == 410 || res.status == 404 && !!sub.mention;
    if (gone && sub.queued)
        return withdrawQueued(space, sub.guid);
    if (gone && reactionSource)
        return withdrawReaction(space, sub.guid);
    if (gone && isDeleted(published))
        return setStatus(space.path, sub.guid, { status: 'deleted' });
    if (gone && sub.update && mayDelete)
        return deleteItem(space, sub.guid, !!sub.mention);
    if (res.status < 200 || res.status >= 300)
        return fail({ code: 'fetch-failed', text: gone && published && rules.allowDelete ? TOO_LATE_TO_DELETE : `The source returned HTTP ${res.status}` }, placeholder, true);

    let feed;
    try {
        feed = parseFeed(await decryptSource(res.body, sub.key));
    } catch (err: any) {
        // Anybody can send a webmention without the key or with a wrong one: it changes nothing (Encrypted
        // Submissions).
        if (err instanceof EncryptionError) return fail({ code: err.code, text: err.message }, placeholder, true);
        if (err instanceof FeedParseError) return fail({ code: 'invalid-feed', text: err.message }, placeholder, true);
        throw err;
    }
    const fragment = fragmentOf(sub.source);
    if (sub.key && feed.items.length > 1)
        return fail({ code: 'ambiguous-source', text: 'An encrypted source must have only one item' });
    const first = findSourceItem(feed, fragment);
    if (first == 'ambiguous')
        return fail({ code: 'ambiguous-source', text: 'The source feed has more than one item; add #guid to the source URL' });
    const found = first ? { item: first } : fragment && !sub.key ? await searchPages(sub.source, feed, f => f.items.find(i => i.guid == fragment)) : { complete: true };
    const src = found.item;
    if (!src) {
        if (sub.queued && 'complete' in found && found.complete) return withdrawQueued(space, sub.guid);
        if (reactionSource && 'complete' in found && found.complete) return withdrawReaction(space, sub.guid);
        const complete = 'complete' in found && found.complete;
        if (complete && isDeleted(published)) return setStatus(space.path, sub.guid, { status: 'deleted' });
        if (sub.update && mayDelete && complete) return deleteItem(space, sub.guid, !!sub.mention);
        return fail({ code: 'item-not-found', text: complete && published && rules.allowDelete ? TOO_LATE_TO_DELETE : 'The item was not found in the source feed' });
    }
    // Its replies answered what it said: a stub never gets a new text.
    if (isDeleted(published)) return fail({ code: 'edit-not-allowed', text: 'The comment was deleted, and can not be published again' });
    // The Reactions RFC: in a space with reactions, a new reply with one character of visible text is a reaction, and
    // one without a removal. A published comment stays a comment.
    if (space.reactions && !sub.mention && parentGuidOf(sub.guid) && (!sub.update || reactionSource)) {
        const kind = classifySubmission(src);
        const text = kind.type == 'reaction' ? kind.text : '';
        if (kind.type != 'comment')
            return processReaction(space, sub, src, text, f => fail(f, { ...placeholder, content_html: escapeHtml(text) }));
    }
    // A reaction edited into a comment: the comment is new.
    if (reactionSource) {
        await withGroupLock(space.path, () => removeReactionOf(space.path, sub.guid));
        sub = { ...sub, update: false };
        delete placeholder._rssmention.edit;
    }
    const { item, failure } = await classify(space, sub, src, submittedAt);
    if (sub.update && !sub.mention) {
        // Changing notifyReplies alone is always allowed, and needs no moderation (Feed Submissions).
        if (published && !failure && sameExceptNotifyReplies(published, item)) return updateNotifyReplies(space, published, item);
        if (!mayEdit) return fail({ code: 'edit-not-allowed', text: rules.allowEdit ? 'It is too late to edit this; only notifyReplies can be changed' : 'Editing is not allowed here; only notifyReplies can be changed' });
    }
    if (failure) {
        // A mention that no longer refers to the post is withdrawn.
        if (sub.update && sub.mention && failure.code == 'mention-missing') return deleteItem(space, sub.guid, true);
        if (sub.queued && sub.mention && failure.code == 'mention-missing') return withdrawQueued(space, sub.guid);
        return fail(failure, item);
    }
    const denied = await checkAccess(space, sub.source);
    if (denied) return fail(denied, item);
    // A new comment that can't be added needs no moderation. With reactions, these checks weren't made on acceptance
    // (Reactions).
    const parent = parentGuidOf(sub.guid);
    const rejected = !sub.update && !sub.mention && parent ? await checkCommentAllowed(space, parent) : undefined;
    if (rejected) return fail(rejected, item);

    const { publish, rating } = await moderate(space, item, src);
    if (rating) item._rssmention.moderation = rating;
    if (!publish) return queueSubmission(space, item);
    const unpublished = await publishDirectly(space, item);
    if (unpublished) return fail(unpublished, item);
}
