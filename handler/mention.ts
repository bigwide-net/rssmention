// The webmention endpoints, with source and target (form-encoded or JSON):
//   POST /groups/:group/comment, /comments/:feed/comment   RFC-4 submissions: new posts and comments, RFC-16 reactions
//   POST /comments/:feed/mention                           mentions of a post of the feed, republished as a link
// Synchronous checks reject bad requests with 400; accepted submissions get 201 with a status page in
// Location and are processed asynchronously, one at a time.
import { allSpaces, getConfig, isModerator, SpaceConfig } from '../lib/config';
import { InvalidRequestError, NotFoundError } from '../lib/exceptions';
import { checkSourceUrl } from '../lib/fetch';
import { depthOf, newCommentGuid, newPostGuid, parentGuidOf, postGuidOf } from '../lib/ids';
import { log as rootLog, LogContext } from '../lib/log';
import { checkArchivePost, checkCommentAllowed, checkFeedPost, checkMentionAllowed, processSubmission } from '../lib/processor';
import { enqueue } from '../lib/queue';
import { IncomingHttpRequest } from '../lib/server-common';
import { checkGuid, checkUrlParam } from '../lib/params';
import { getStatus, setStatus } from '../lib/status';
import {
    findComment, findInQueue, findMention, findPending, findPublishedPost, findQueuedSource, findSource, isReview, isSourceGuid, postExists, readComments,
    readMentions, readPostMeta, readQueue, withGroupLock, writePostMeta,
} from '../lib/storage';
import { normalizeFeedRef, ownOrigins, parseTarget, sourceKey, statusUrl, Target } from '../lib/urls';

// Sources that are currently queued or processed, per space: source key -> guid.
const pending = new Map<string, string>();

// ---- Rating again what the model couldn't rate ----

// In the `ai` mode, a submission that the model couldn't rate (e.g. its provider was overloaded) waits in the queue.
// Every RERATE_INTERVAL_MS, such submissions are processed again, as if re-sent, at most RERATE_MAX_TIMES each: the
// model may rate them now, and publish them.
export const RERATE_INTERVAL_MS = 10 * 60_000;
export const RERATE_MAX_TIMES = 6;
// By space path and guid: how often it was processed again.
const reratings = new Map<string, number>();
const rerateLog = rootLog.sub('moderation');

/** Processes the submissions again that wait in the queue without a rating, in spaces moderated by the model. */
export async function rerateUnrated(): Promise<void> {
    for (const space of allSpaces(getConfig()).filter(s => s.moderation.mode == 'ai')) {
        for (const item of await readQueue(space.path)) {
            const { source, target, kind, moderation } = item._rssmention;
            const times = reratings.get(`${space.path} ${item.id}`) ?? 0;
            const key = `${space.path} ${sourceKey(source)}`;
            if (isReview(item) || moderation || times >= RERATE_MAX_TIMES || pending.has(key)) continue;
            reratings.set(`${space.path} ${item.id}`, times + 1);
            pending.set(key, item.id);
            rerateLog.info('Rating {0} again', item.id);
            try {
                enqueue(() => processSubmission({ space, guid: item.id, source, target, update: false, queued: true, ...(kind == 'mention' ? { mention: true } : {}) })
                    .finally(() => pending.delete(key)));
            } catch {
                // The processing queue is full: next time.
                pending.delete(key);
                reratings.set(`${space.path} ${item.id}`, times);
            }
        }
    }
}

export function startRerating() {
    return setInterval(() => rerateUnrated().catch(err => rerateLog.error('Rating again failed: {0}', err.message)), RERATE_INTERVAL_MS).unref();
}

// The space of a request: path parameter `group` (/groups/:group) or `feed` (/comments/:feed).
export function getSpace(event: IncomingHttpRequest): SpaceConfig {
    const config = getConfig();
    const { group, feed } = event.pathParameters;
    if (group !== undefined) {
        if (!Object.hasOwn(config.groups, group)) throw new NotFoundError('Unknown group');
        return config.groups[group];
    }
    if (feed !== undefined && Object.hasOwn(config.feedComments, feed))
        return config.feedComments[feed];
    throw new NotFoundError('Unknown feed');
}

async function newGuid(space: SpaceConfig, target: Target): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
        if (target.kind == 'group') {
            const guid = newPostGuid();
            if (!(await postExists(space.path, guid)) && !getStatus(space.path, guid) && !(await findInQueue(space.path, guid))) return guid;
        } else {
            const guid = newCommentGuid(target.guid);
            const taken = (await readComments(space.path, target.guid)).some(i => i.id == guid)
                || (await readComments(space.path, target.guid, 'failed')).some(i => i.id == guid)
                || (target.kind == 'post' && space.acceptMentions && (
                    (await readMentions(space.path, target.guid)).some(i => i.id == guid)
                    || (await readMentions(space.path, target.guid, 'failed')).some(i => i.id == guid)))
                || (await readQueue(space.path)).some(i => i.id == guid)
                || getStatus(space.path, guid)
                // the guid of a reaction (RFC-16), which has no item
                || space.reactions && await isSourceGuid(space.path, guid);
            if (!taken) return guid;
        }
    }
    throw new Error('Could not create a unique guid');
}

// Checks that the target exists and accepts a new post, comment, reaction or mention from `source`. For posts of a
// feedComments space, the feed is fetched to check that the post exists and allows comments; its
// metadata is created on the first reply and its link kept up to date.
async function checkTarget(space: SpaceConfig, target: Target, mention: boolean, source: string): Promise<void> {
    if (mention && target.kind != 'post')
        throw new InvalidRequestError('Mentions can only refer to posts of the feed');
    if (target.kind == 'group') {
        if (!space.acceptPosts)
            throw new InvalidRequestError('This group does not accept new posts');
        // RFC-4 restricted: the author feed's host is the author's domain (requireSocialSpec).
        if (space.posts.restricted && !isModerator(space, new URL(source).hostname))
            throw new InvalidRequestError(`Only some authors can post to ${space.name}`);
        return;
    }
    const postGuid = postGuidOf(target.guid);
    const meta = await readPostMeta(space.path, postGuid);
    if (target.kind == 'post' && !target.external && !(await findPublishedPost(space.path, target.guid)))
        throw new InvalidRequestError('The target post does not exist');
    if (target.kind == 'comment' && !(await findComment(space.path, target.guid)))
        throw new InvalidRequestError('The target comment does not exist');
    const external = target.kind == 'post' ? target.external : meta?.external;
    if (external) {
        const archive = target.kind == 'post' ? target.archive : undefined;
        const result = archive ? await checkArchivePost(space, archive, external) : await checkFeedPost(space, external);
        if ('failure' in result)
            throw new InvalidRequestError(result.failure.text);
        const externalUrl = result.item.url;
        if (!meta || meta.externalUrl != externalUrl)
            await withGroupLock(space.path, async () => {
                const current = await readPostMeta(space.path, postGuid);
                const { externalUrl: _old, ...rest } = current ?? { guid: postGuid, archive: 0, external, allowComments: true, counts: {}, total: 0 };
                await writePostMeta(space.path, { ...rest, ...(externalUrl ? { externalUrl } : {}) });
            });
    }
    // With reactions (RFC-16), only what applies to them too: whether the submission is a comment shows after fetching it.
    const failure = mention ? await checkMentionAllowed(space, target.guid) : await checkCommentAllowed(space, target.guid, !!space.reactions);
    if (failure) throw new InvalidRequestError(failure.text);
}

// POST …/comment: RFC-4 submissions of posts and comments.
export function commentHandler(log: LogContext, event: IncomingHttpRequest) {
    return submit(log, event, false);
}

// POST /comments/:feed/mention: mentions of a post of the feed.
export function mentionHandler(log: LogContext, event: IncomingHttpRequest) {
    return submit(log, event, true);
}

async function submit(log: LogContext, event: IncomingHttpRequest, mention: boolean) {
    const config = getConfig();
    const space = getSpace(event);
    if (mention && !space.acceptMentions)
        throw new InvalidRequestError('This feed does not accept mentions');
    const source = checkUrlParam(event.body?.source, 'source');
    const target = checkUrlParam(event.body?.target, 'target');

    const sourceProblem = checkSourceUrl(source);
    if (sourceProblem)
        throw new InvalidRequestError(sourceProblem);
    if (ownOrigins(config).includes(new URL(source).origin))
        throw new InvalidRequestError('source must not be on this server');
    const parsedTarget = parseTarget(config, space, target);

    const key = `${space.path} ${sourceKey(source)}`;
    if (pending.has(key))
        throw new InvalidRequestError('This source is already being processed');

    let guid: string;
    const existing = await findSource(space.path, sourceKey(source));
    // A source that waits in the moderation queue and was never published: the resubmission replaces it.
    const queued = existing ? undefined : await findQueuedSource(space.path, sourceKey(source));
    if (queued) {
        if ((queued._rssmention.kind == 'mention') != mention)
            throw new InvalidRequestError(mention ? 'This source was submitted as a comment; send it to the comment endpoint'
                : 'This source was submitted as a mention; send it to the mention endpoint');
        if (normalizeFeedRef(queued._rssmention.target, space) != normalizeFeedRef(target, space))
            throw new InvalidRequestError('An edited submission must keep its target');
        guid = queued.id;
    } else if (existing) {
        // Accepted even if the rules allow neither edits nor deletes: changing notifyReplies is always
        // allowed (RFC-4), which only shows after fetching the source.
        const mentionItem = parentGuidOf(existing) ? await findMention(space.path, existing) : undefined;
        if (!!mentionItem != mention)
            throw new InvalidRequestError(mention ? 'This source was submitted as a comment; send it to the comment endpoint'
                : 'This source was submitted as a mention; send it to the mention endpoint');
        const published = mentionItem ?? (parentGuidOf(existing) ? await findComment(space.path, existing) : await findPublishedPost(space.path, existing));
        if (published && normalizeFeedRef(published._rssmention.target, space) != normalizeFeedRef(target, space))
            throw new InvalidRequestError('An edited submission must keep its target');
        guid = existing;
    } else {
        await checkTarget(space, parsedTarget, mention, source);
        guid = await newGuid(space, parsedTarget);
        if (parsedTarget.kind != 'group' && depthOf(guid) > space.comments.maxDepth && !space.reactions)
            throw new InvalidRequestError('Maximum comment depth reached');
    }

    pending.set(key, guid);
    setStatus(space.path, guid, { status: 'waiting' });
    try {
        enqueue(async () => {
            try {
                await processSubmission({ space, guid, source, target, update: !!existing, ...(mention ? { mention } : {}), ...(queued ? { queued: true } : {}) });
            } catch (err) {
                setStatus(space.path, guid, { status: 'failure', code: 'internal', text: 'Internal error while processing the submission' });
                throw err;
            } finally {
                pending.delete(key);
            }
        });
    } catch (err) {
        pending.delete(key);
        setStatus(space.path, guid, { status: 'failure', code: 'queue-full', text: 'Too many pending submissions' });
        throw err;
    }
    log.info('Accepted {0} for {1} as {2}', source, target, guid);

    const location = statusUrl(config, space, guid);
    event.responseStatus = 201;
    event.responseHeaders = { ...event.responseHeaders, Location: location };
    return { status: 'waiting', guid, statusUrl: location };
}

export async function statusHandler(_log: LogContext, event: IncomingHttpRequest) {
    const space = getSpace(event);
    const guid = checkGuid(event.pathParameters.guid, 'status');
    // Submissions may wait for a moderator longer than statuses are kept in memory.
    const status = getStatus(space.path, guid) ?? (await findPending(space.path, guid) ? { status: 'pending' } : undefined);
    if (!status)
        throw new NotFoundError('Unknown or expired status');
    return status;
}
