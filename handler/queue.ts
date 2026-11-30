// The moderation queue of a space: a JSON Feed with the posts, comments and mentions that wait for a
// moderator, and RFC-9 actions to approve or reject them. With `moderation.review`, it also has the items
// that were published without a moderator, to dismiss or to remove. Only the space's moderators and the
// global ones may read it and act, proven with RFC-10 identity tokens: the feed is `restricted`, and its
// buttons have `identity`. The combined queue has the entries of all spaces that the reader moderates.
//
//   GET  /groups/:group/queue.json, /comments/:feed/queue.json, /queue.json (combined)
//   POST …/queue/approve/:guid, …/queue/reject/:guid, …/queue/dismiss/:guid   (RFC-9 body: {id, values: {reason}})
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

// Where an entry comes from, e.g. "Comment from @bob.example", "Edited reply from bob.example".
function originText(item: StoredItem): string {
    const internal = item._rssmention;
    const kind = internal.kind == 'comment' && parentGuidOf(parentGuidOf(item.id)!) ? 'Reply' : KIND_LABELS[internal.kind];
    const account = item._source?.accounts?.socialspec;
    return `${internal.edit ? `Edited ${kind.toLowerCase()}` : kind} from ${account ?? hostOf(internal.source)}`;
}

const FALLBACK = '<p class="without-extension-actions">To moderate, use a feed reader that supports '
    + 'feed actions (RFC-9) and identity tokens (RFC-10), or the admin API.</p>';

const fallbackLine = (text: string, url?: string) =>
    `<p class="without-extension-actions"><small>${url ? `<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>` : escapeHtml(text)}</small></p>`;

/**
 * A queue entry as a feed item. In the combined queue (`combined`), the origin names the space, and each
 * control carries the space's action URL.
 */
function queueItem(config: Config, space: SpaceConfig, item: StoredItem, combined: boolean) {
    const internal = item._rssmention;
    const origin = originText(item) + (combined ? ` in ${space.name}` : '');
    const rating = internal.moderation;
    const reviewUrl = internal.reviewUrl;
    const note = reviewUrl !== undefined
        ? rating ? moderationNote(rating, 'Published by auto-moderation') : 'Published without moderation'
        : rating && moderationNote(rating);
    const control = (template: 'approve' | 'reason' | 'reject' | 'dismiss', group: string, extra: Record<string, string> = {}) => ({
        template, group, ...extra,
        ...(combined && template != 'reason' ? { action: queueActionTemplate(config, space, template) } : {}),
    });
    const what = internal.kind == 'post' ? 'post and all replies to it' : internal.kind == 'comment' ? 'comment and all replies to it' : 'mention';
    return {
        id: item.id,
        ...(item.url ? { url: item.url } : {}),
        ...(item.title !== undefined ? { title: item.title } : {}),
        content_html: item.content_html + fallbackLine(origin, internal.source) + (note ? fallbackLine(note, reviewUrl) : '') + FALLBACK,
        date_published: internal.submittedAt,
        ...(item.authors ? { authors: item.authors } : {}),
        _source: {
            about: SOURCE_ABOUT,
            ...(item._source?.markdown ? { markdown: item._source.markdown } : {}),
            ...(item._source?.accounts ? { accounts: item._source.accounts } : {}),
            inReplyTo: { value: internal.target },
        },
        _actions: {
            about: ACTIONS_ABOUT,
            actions: [
                { type: 'display', text: origin, url: internal.source, group: 'about' },
                ...(note ? [{ type: 'display', text: note, ...(reviewUrl ? { url: reviewUrl } : {}), group: 'about' }] : []),
                ...(reviewUrl !== undefined
                    ? [control('dismiss', 'dismiss'), control('reason', 'reject', { label: 'Reason for removing (optional)' }),
                        control('reject', 'reject', { label: 'Remove', confirm: `Remove the published ${what} from the site?` })]
                    : [control('approve', 'approve'), control('reason', 'reject'), control('reject', 'reject')]),
            ],
        },
    };
}

// The templates of a queue feed: with the space's action URLs, or without any (combined: items have them).
function templates(config: Config, space?: SpaceConfig) {
    const action = (name: 'approve' | 'reject' | 'dismiss') => space ? { action: queueActionTemplate(config, space, name) } : {};
    return {
        approve: { type: 'button', label: 'Approve', style: 'major', ...action('approve'), identity: true },
        reason: { type: 'input', name: 'reason', label: 'Reason for rejecting (optional)', maxLength: MAX_REASON_LENGTH },
        reject: { type: 'button', label: 'Reject', ...action('reject'), identity: true },
        dismiss: { type: 'button', label: 'Dismiss', style: 'major', ...action('dismiss'), identity: true },
    };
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
    return feedResponse(event, {
        version: 'https://jsonfeed.org/version/1.1',
        title: `${space.name}: moderation queue`,
        description: `Submissions to ${space.name} that wait for a moderator${space.moderation.review ? ', and published ones to review' : ''}, newest first.`,
        home_page_url: space.type == 'group' ? postsFeedUrl(config, space, 'json') : space.feeds![0],
        feed_url: queueUrl(config, space),
        _actions: { about: ACTIONS_ABOUT, templates: templates(config, space) },
        items: (await readQueue(space.path)).map(item => queueItem(config, space, item, false)),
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
    return feedResponse(event, {
        version: 'https://jsonfeed.org/version/1.1',
        title: `${host}: moderation queue`,
        description: `What waits for @${reader} in ${spaces.map(s => s.name).join(', ')}, newest first.`,
        home_page_url: config.baseUrl + '/',
        feed_url: combinedQueueUrl(config),
        _actions: { about: ACTIONS_ABOUT, templates: templates(config) },
        items: entries.map(({ space, item }) => queueItem(config, space, item, true)),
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
