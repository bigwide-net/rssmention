// The moderation queue of a space: a JSON Feed with the posts, comments and mentions that wait for a
// moderator, and RFC-9 actions to approve or reject them. With `moderation.review`, it also has the items
// that were published without a moderator, to dismiss or to remove. Only the space's moderators and the
// global ones may read it and act, proven with RFC-10 identity tokens: the feed is `restricted`, and its
// buttons have `identity`. The combined queue has the entries of all spaces that the reader moderates.
//
//   GET  /groups/:group/queue.json, /comments/:feed/queue.json, /queue.json (combined)
//   POST …/queue/approve/:guid, …/queue/reject/:guid, …/queue/dismiss/:guid   (RFC-9 body: {id, values: {reason}})
//
// Rejecting and removing ask for the reason in a dialog (RFC-9), which keeps the item's actions short.
import { Config, getConfig, SpaceConfig } from '../lib/config';
import { escapeHtml } from '../lib/content';
import { HttpError, InvalidRequestError } from '../lib/exceptions';
import { bearerToken, IdentityError, verifyIdentityToken } from '../lib/identity';
import { parentGuidOf } from '../lib/ids';
import { LogContext } from '../lib/log';
import { moderationNote } from '../lib/moderation';
import { approveSubmission, dismissReview, rejectSubmission } from '../lib/processor';
import { checkGuid, checkOptionalLine } from '../lib/params';
import { IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { readQueue, SOURCE_ABOUT, StoredItem } from '../lib/storage';
import { combinedQueueUrl, postsFeedUrl, queueActionTemplate, queueUrl } from '../lib/urls';
import { forumOf } from './forum';
import { getSpace } from './mention';

export const ACTIONS_ABOUT = 'https://github.com/bigwide-net/RFCs/blob/main/RFC-9-Feed-Actions.md';
export const MAX_REASON_LENGTH = 500;

export function isModerator(space: SpaceConfig, host: string): boolean {
    return space.moderators.includes(host) || getConfig().moderators.includes(host);
}

const allSpaces = (config: Config) => [...Object.values(config.groups), ...Object.values(config.feedComments)];

/**
 * The domain of the reader, from its identity token. `read` for fetching a feed, which accepts read
 * tokens. Throws 401 without a valid token.
 */
async function identify(event: IncomingHttpRequest, realm: string, what: string, read: boolean): Promise<string> {
    const token = bearerToken(event.headers);
    if (!token)
        throw new IdentityError(401, `Only ${what} can ${read ? 'read this feed' : 'moderate'}. `
            + 'Use a feed reader that supports identity tokens (RFC-10), and subscribe as yourself.', undefined, realm);
    return (await verifyIdentityToken(token, new URL(getConfig().baseUrl).origin, read)).host;
}

// The domain of a moderator of the space. Throws 401 without a valid token, 403 for other domains.
async function moderator(event: IncomingHttpRequest, space: SpaceConfig, read: boolean): Promise<string> {
    const host = await identify(event, `${space.name}: moderation queue`, `the moderators of ${space.name}`, read);
    if (!isModerator(space, host)) throw new HttpError('Forbidden', 403, `@${host} is not a moderator of ${space.name}`);
    return host;
}

const KIND_LABELS = { post: 'Post', comment: 'Comment', mention: 'Mention' };

const hostOf = (url: string) => {
    try {
        return new URL(url).hostname;
    } catch {
        return url;
    }
};

// A comment that answers another comment, not the post.
const isReplyToComment = (item: StoredItem) => item._rssmention.kind == 'comment' && !!parentGuidOf(parentGuidOf(item.id)!);

// Where an entry comes from, e.g. "Comment from @bob.example", "Edited reply from bob.example".
function originText(item: StoredItem): string {
    const internal = item._rssmention;
    const kind = isReplyToComment(item) ? 'Reply' : KIND_LABELS[internal.kind];
    const account = item._source?.accounts?.socialspec;
    return `${internal.edit ? `Edited ${kind.toLowerCase()}` : kind} from ${account ?? hostOf(internal.source)}`;
}

const FALLBACK = '<p class="without-extension-actions">Moderating needs a feed reader that supports feed actions, '
    + 'like <a href="https://downread.com/">Downread</a>.</p>';

const fallbackLine = (text: string, url?: string) =>
    `<p class="without-extension-actions"><small>${url ? `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>` : escapeHtml(text)}</small></p>`;

// The "In reply to …" line for readers without inReplyTo (RFC-1 fallback HTML, RFC-8): the queue shows
// entries outside their thread. Its text is the feed's title, else the address.
const replyFallback = (target: string, feedTitle?: string) =>
    `<p class="without-extension-source-inreplyto">In reply to <a href="${escapeHtml(target)}">${escapeHtml(feedTitle ?? target)}</a></p>`;

type Kind = keyof typeof KIND_LABELS;
const REMOVED = { post: 'post and all replies to it', comment: 'comment and all replies to it', mention: 'mention' };

// The dialog that asks for the reason of rejecting (`kind` undefined) or of removing a published `kind`.
function reasonDialog(config: Config, space: SpaceConfig, kind?: Kind) {
    return {
        type: 'dialog',
        title: kind ? `Remove this ${kind}` : 'Reject the submission',
        actions: [
            ...(kind ? [{ type: 'display', text: `Remove the published ${REMOVED[kind]} from the site?` }] : []),
            { type: 'input', name: 'reason', label: `Reason for ${kind ? 'removing' : 'rejecting'} (optional)`, maxLength: MAX_REASON_LENGTH, group: 'reject' },
            { type: 'display', text: 'The author sees the reason on the submission\'s status page.', style: 'fine', group: 'reject' },
            { type: 'button', label: 'Cancel', group: 'reject' },
            { type: 'button', label: kind ? 'Remove' : 'Reject', style: 'major', action: queueActionTemplate(config, space, 'reject'), identity: true, group: 'reject' },
        ],
    };
}

/**
 * A queue entry as a feed item. The dialogs its buttons open are added to `dialogs` (the feed's templates).
 * In the combined queue (`n`, the space's index, given), the origin names the space, each control carries
 * the space's action URL, and the dialog names have `n` (entries can't change a dialog's action URLs).
 */
function queueItem(config: Config, space: SpaceConfig, item: StoredItem, dialogs: Record<string, object>, n?: number) {
    const combined = n !== undefined;
    const internal = item._rssmention;
    const origin = originText(item) + (combined ? ` in ${space.name}` : '');
    const rating = internal.moderation;
    const reviewUrl = internal.reviewUrl;
    const note = reviewUrl !== undefined
        ? rating ? moderationNote(rating, 'Published by auto-moderation') : 'Published without moderation'
        : rating && moderationNote(rating);
    const control = (template: 'approve' | 'dismiss') =>
        ({ template, group: 'decide', ...(combined ? { action: queueActionTemplate(config, space, template) } : {}) });
    // The button that asks for the reason in a dialog: Reject for waiting entries, Remove for published ones.
    const reasonButton = (kind?: Kind) => {
        const name = (kind ? `remove-${kind}` : 'rejection') + (combined ? `-${n}` : '');
        dialogs[name] ??= reasonDialog(config, space, kind);
        return { type: 'button', label: kind ? 'Remove' : 'Reject', dialog: name, group: 'decide' };
    };
    // The title of the feed of what the entry answers, as in the comment feeds: the space's name for posts,
    // comments on a post and mentions (a reply to a comment would need the comment's own title).
    const feedTitle = isReplyToComment(item) ? undefined : space.name;
    return {
        id: item.id,
        ...(item.url ? { url: item.url } : {}),
        ...(item.title !== undefined ? { title: item.title } : {}),
        content_html: replyFallback(internal.target, feedTitle) + item.content_html + fallbackLine(origin, internal.source) + (note ? fallbackLine(note, reviewUrl) : '') + FALLBACK,
        date_published: internal.submittedAt,
        ...(item.authors ? { authors: item.authors } : {}),
        _source: {
            about: SOURCE_ABOUT,
            ...(item._source?.markdown ? { markdown: item._source.markdown } : {}),
            ...(item._source?.accounts ? { accounts: item._source.accounts } : {}),
            inReplyTo: { value: internal.target, ...(feedTitle ? { feedTitle } : {}) },
        },
        _actions: {
            about: ACTIONS_ABOUT,
            actions: [
                // One line of plain text: where it comes from, and the moderation's note (the links are in the fallback).
                { type: 'display', text: note ? `${origin}. ${note}` : origin, style: 'fine', group: 'about' },
                ...(reviewUrl !== undefined
                    ? [control('dismiss'), reasonButton(internal.kind)]
                    : [control('approve'), reasonButton()]),
            ],
        },
    };
}

// The templates of a queue feed: with the space's action URLs, or without them (combined: items have them),
// and the dialogs its items open.
function templates(config: Config, dialogs: Record<string, object>, space?: SpaceConfig) {
    const action = (name: 'approve' | 'dismiss') => space ? { action: queueActionTemplate(config, space, name) } : {};
    return {
        approve: { type: 'button', label: 'Approve', style: 'major', ...action('approve'), identity: true },
        dismiss: { type: 'button', label: 'Dismiss', style: 'major', ...action('dismiss'), identity: true },
        ...dialogs,
    };
}

/**
 * The forum's avatar as a queue's icon: of the forum the group `space` is a board of; for the combined queue (no
 * `space`), of the forum on baseUrl's host, or of the only forum. Undefined for feed comments and forums without.
 */
function forumIcon(config: Config, space?: SpaceConfig): { icon: string, favicon: string } | {} {
    const base = new URL(config.baseUrl);
    const forum = space
        ? space.type == 'group' ? config.forums.find(f => f.groups.includes(space.id)) : undefined
        : forumOf(base.host) ?? (config.forums.length == 1 ? config.forums[0] : undefined);
    if (!forum?.avatar) return {};
    const url = `${forum.host == '*' ? base.origin : `https://${forum.host}`}/icon.${forum.avatar.ext}`;
    return { icon: url, favicon: url };
}

function feedResponse(event: IncomingHttpRequest, feed: object): RawResponse {
    // A personal view: no shared caches (RFC-10).
    event.responseHeaders = { ...event.responseHeaders, 'Cache-Control': 'private, no-store', 'Vary': 'Authorization' };
    return new RawResponse(JSON.stringify(feed, null, 1), 'application/feed+json; charset=utf-8');
}

// GET …/queue.json
export async function queueFeedHandler(_log: LogContext, event: IncomingHttpRequest) {
    const config = getConfig();
    const space = getSpace(event);
    await moderator(event, space, true);
    const dialogs: Record<string, object> = {};
    const items = (await readQueue(space.path)).map(item => queueItem(config, space, item, dialogs));
    return feedResponse(event, {
        version: 'https://jsonfeed.org/version/1.1',
        title: `${space.name}: moderation queue`,
        description: `${space.type == 'group' ? 'Posts and comments' : space.acceptMentions ? 'Comments and mentions' : 'Comments'} waiting for a moderator${space.moderation.review ? ' or a review' : ''}.`,
        home_page_url: space.type == 'group' ? postsFeedUrl(config, space, 'json') : space.feeds![0],
        feed_url: queueUrl(config, space),
        ...forumIcon(config, space),
        _actions: { about: ACTIONS_ABOUT, templates: templates(config, dialogs, space) },
        items,
    });
}

// GET /queue.json: the entries of all spaces that the reader moderates, newest first.
export async function combinedQueueFeedHandler(_log: LogContext, event: IncomingHttpRequest) {
    const config = getConfig();
    const host = new URL(config.baseUrl).host;
    const reader = await identify(event, `${host}: moderation queue`, 'moderators', true);
    const spaces = allSpaces(config).filter(space => isModerator(space, reader));
    if (!spaces.length) throw new HttpError('Forbidden', 403, `@${reader} is not a moderator here`);
    const entries = (await Promise.all(spaces.map(async space => (await readQueue(space.path)).map(item => ({ space, item })))))
        .flat()
        .sort((a, b) => b.item._rssmention.submittedAt.localeCompare(a.item._rssmention.submittedAt));
    const dialogs: Record<string, object> = {};
    const items = entries.map(({ space, item }) => queueItem(config, space, item, dialogs, spaces.indexOf(space)));
    return feedResponse(event, {
        version: 'https://jsonfeed.org/version/1.1',
        // Without the host: readers show it in the host's folder (the same title as its link in host-meta.json).
        title: 'All moderation queues',
        description: 'Everything waiting for you as a moderator.',
        home_page_url: config.baseUrl + '/',
        feed_url: combinedQueueUrl(config),
        ...forumIcon(config),
        _actions: { about: ACTIONS_ABOUT, templates: templates(config, dialogs) },
        items,
    });
}

// The guid of an action request: the path parameter, which the body's id must not contradict.
function actionGuid(event: IncomingHttpRequest): string {
    const guid = checkGuid(event.pathParameters.guid, 'id');
    const id = event.body?.id;
    if (id !== undefined && id != guid) throw new InvalidRequestError('The id in the body differs from the one in the URL');
    return guid;
}

// An RFC-9 failure: the message, and a display instead of the buttons.
const actionFailure = (status: number, message: string) =>
    new HttpError(status == 404 ? 'NotFound' : 'Conflict', status, message, { actions: [{ type: 'display', text: message }] });

const GONE = 'This entry was handled already, or withdrawn';

// POST …/queue/approve/:guid
export async function approveActionHandler(_log: LogContext, event: IncomingHttpRequest) {
    const space = getSpace(event);
    const host = await moderator(event, space, false);
    const guid = actionGuid(event);
    const outcome = await approveSubmission(space, guid, host);
    if (outcome.status == 'not-found') throw actionFailure(404, GONE);
    if (outcome.status == 'failure') throw actionFailure(409, `Not published: ${outcome.failure.text}`);
    return { message: 'Approved', actions: [{ type: 'display', text: `Approved by @${host}`, url: outcome.pubUrl }] };
}

// POST …/queue/reject/:guid: rejects a waiting submission, or removes a published item under review.
export async function rejectActionHandler(_log: LogContext, event: IncomingHttpRequest) {
    const space = getSpace(event);
    const host = await moderator(event, space, false);
    const guid = actionGuid(event);
    const reason = event.body?.values?.reason;
    if (!await rejectSubmission(space, guid, host, reason === null ? undefined : checkOptionalLine(reason, 'reason', MAX_REASON_LENGTH)))
        throw actionFailure(404, GONE);
    return { message: 'Rejected', actions: [{ type: 'display', text: `Rejected by @${host}` }] };
}

// POST …/queue/dismiss/:guid: keeps a published item under review.
export async function dismissActionHandler(_log: LogContext, event: IncomingHttpRequest) {
    const space = getSpace(event);
    const host = await moderator(event, space, false);
    if (!await dismissReview(space, actionGuid(event), host)) throw actionFailure(404, GONE);
    return { message: 'Dismissed', actions: [{ type: 'display', text: `Dismissed by @${host}` }] };
}
