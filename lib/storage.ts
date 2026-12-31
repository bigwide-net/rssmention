// File-based storage. All data of a space lives in $RSSMENTION_VAR/<space path>, i.e. groups/<group>
// for groups and comments/<feed> for feedComments. Storage functions take the space path.
//
//   group-{failed,published}.json                  the latest 50 items, newest first
//   archive/group-{...}-<n>.json                    archives of 50 items each, n = 1, 2, ...; items never
//                                                   move between them. group-published-<n>.json is
//                                                   JSON Feed archive number n - 1 of the posts feed.
//   comments/<post-guid>/post.json                  post metadata: archive number, comment counts, allowComments
//   comments/<post-guid>/comments-published-<parent-guid>.json   direct replies to a post or comment
//   comments/<post-guid>/comments-failed-<parent-guid>.json      failed replies (latest 50)
//   comments/<post-guid>/mentions-{published,failed}.json         mentions of a post (feeds only; failed: latest 50)
//   comments/<post-guid>/reactions.json             reactions to the post and its comments, by account
//   sources.json                                    source URL -> guid, to recognize re-sent webmentions
//   queue.json                                      the moderation queue, newest first: posts, comments and
//                                                   mentions that wait for a moderator, and (with
//                                                   moderation.review) published ones to review
//   moderation-tokens.json                          the tokens auto-moderation used today
//
// Files are written atomically (temp file + rename). Writers serialize per space with withGroupLock.
import { promises as fs } from 'fs';
import path from 'path';
import { getConfig } from './config';
import { isSelfOrDescendant, parentGuidOf, postGuidOf } from './ids';
import type { StoredRating } from './moderation';
import { time } from './server-common';

export const FEED_FILE_SIZE = 50;
export const JSON_FEED_VERSION = 'https://jsonfeed.org/version/1.1';
export const SOURCE_ABOUT = 'https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Source.md';

export type LogKind = 'failed' | 'published';

// A mention sent for a published item: the notified domain and the target.
export interface SentMention {
    host: string;
    target: string;
    // the endpoint to send to, if not the one in the host's host-meta.json (Sharing and Linking: the mention endpoint
    // of a shared item's feed)
    endpoint?: string;
}

export interface ItemInternal {
    kind: 'post' | 'comment' | 'mention';
    source: string;
    target: string;
    submittedAt: string;
    failure?: { code: string, text: string };
    edit?: boolean;
    // the source is encrypted (Encrypted Submissions), so nothing links to it; its key isn't stored
    encrypted?: true;
    replacedByAdmin?: boolean;
    // the moderator (domain) or "admin" who approved or rejected the item in the moderation queue
    approvedBy?: string;
    rejectedBy?: string;
    // queue entries only: the address of the item, published without a moderator, that moderators review
    reviewUrl?: string;
    // the rating of auto-moderation, if it was asked
    moderation?: StoredRating;
    // allowComments requested by the submitter (rm:commenting / _commenting on the source item)
    allowComments?: boolean;
    // Feed Submissions notifyReplies: false from the source item; republished, and no reply mentions are sent for it
    notifyReplies?: false;
    // mentions sent for the published item: each account is notified once per item
    mentioned?: SentMention[];
    // a deleted comment that is kept without its content and author, because it has replies
    deleted?: true;
    // JSON Feed Archives index of a published post: 0 for the first post of a group, never changed or used again
    index?: number;
}

// A JSON Feed item plus rssmention's internal data in _rssmention (removed before serving).
export interface StoredItem {
    id: string;
    url?: string;
    title?: string;
    content_html: string;
    date_published: string;
    date_modified?: string;
    authors?: { name: string }[];
    _source?: { about: string, markdown?: string, accounts?: Record<string, string> };
    _rssmention: ItemInternal;
}

export interface FeedFile {
    version: string;
    title?: string;
    items: StoredItem[];
    // JSON Feed Archives next_index: in the newest archive of the published posts, the index of the next post
    nextIndex?: number;
}

// Sharing and Linking: the mentions of a post are its shares, counted up to this limit. Once a post reaches it, it
// shows "100+" shares for good and takes no more mentions (Feed Submissions, Capped counts).
export const SHARE_LIMIT = 100;

// The share count to publish: the number of mentions, or "<limit>+" once the post reached the limit.
export const shareCount = (meta: PostMeta | undefined): number | string | undefined =>
    meta?.sharesCapped ? SHARE_LIMIT + '+' : meta?.mentions || undefined;

export interface PostMeta {
    guid: string;
    // archive/group-published-<archive>.json contains the post (0 for posts of feedComments)
    archive: number;
    // feedComments: the guid of the post in the feed, and its link (url) as last seen there
    external?: string;
    externalUrl?: string;
    allowComments: boolean;
    // guid (post or comment) -> number of direct replies (without mentions)
    counts: Record<string, number>;
    // all comments of the post at all levels (without mentions)
    total: number;
    // number of published mentions
    mentions?: number;
    // Sharing and Linking: the mentions (shares) reached SHARE_LIMIT once; the post shows "<limit>+" shares for good
    sharesCapped?: boolean;
    // The Reactions RFC: guid (post or comment) -> emoji -> number of reactions; only items with reactions
    reactions?: Record<string, Record<string, number>>;
}

// An account's reaction to a post or comment: the emoji as the policy spelled it, and the submission that set it.
export interface StoredReaction {
    emoji: string;
    // the guid that the submission got, and its source
    guid: string;
    source: string;
    date: string;
}

// reactions.json: guid of the post or comment -> socialspec account (e.g. "@bob.example") -> its reaction
export type ReactionsFile = Record<string, Record<string, StoredReaction>>;

export function spaceDir(space: string): string {
    return path.join(getConfig().varDir, space);
}

function logPath(space: string, kind: LogKind): string {
    return path.join(spaceDir(space), `group-${kind}.json`);
}

function archivePath(space: string, kind: LogKind, n: number): string {
    return path.join(spaceDir(space), 'archive', `group-${kind}-${n}.json`);
}

function postDir(space: string, postGuid: string): string {
    return path.join(spaceDir(space), 'comments', postGuid);
}

function commentsPath(space: string, parentGuid: string, kind: 'published' | 'failed'): string {
    return path.join(postDir(space, postGuidOf(parentGuid)), `comments-${kind}-${parentGuid}.json`);
}

// ---- low-level file helpers ----

export async function readJson<T>(file: string): Promise<T | undefined> {
    try {
        return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (err: any) {
        if (err.code == 'ENOENT') return undefined;
        throw err;
    }
}

let tmpCounter = 0;
export async function writeJson(file: string, data: any): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(data, null, 1));
    await fs.rename(tmp, file);
}

async function readItems(file: string): Promise<StoredItem[]> {
    return (await readJson<FeedFile>(file))?.items ?? [];
}

async function writeItems(file: string, items: StoredItem[], title?: string, nextIndex?: number): Promise<void> {
    await writeJson(file, { version: JSON_FEED_VERSION, title, items, ...(nextIndex !== undefined ? { nextIndex } : {}) } satisfies FeedFile);
}

// ---- change listeners ----

// Called after something that a group's posts feed shows has been written (the feed may be unchanged).
const postsFeedListeners: ((space: string) => void)[] = [];

export function onPostsFeedChange(listener: (space: string) => void) {
    postsFeedListeners.push(listener);
}

const postsFeedChanged = (space: string) => postsFeedListeners.forEach(l => l(space));

// ---- locking ----

const locks = new Map<string, Promise<unknown>>();

// Runs fn after all previously queued fns for the space have finished.
export function withGroupLock<T>(space: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(space) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(fn);
    const tail = result.catch(() => {});
    locks.set(space, tail);
    tail.then(() => { if (locks.get(space) === tail) locks.delete(space); });
    return result;
}

// ---- group logs (submissions, failed, published) ----

export async function listArchives(space: string, kind: LogKind): Promise<number[]> {
    let files: string[];
    try {
        files = await fs.readdir(path.join(spaceDir(space), 'archive'));
    } catch (err: any) {
        if (err.code == 'ENOENT') return [];
        throw err;
    }
    const re = new RegExp(`^group-${kind}-(\\d+)\\.json$`);
    return files.map(f => re.exec(f)).filter(m => !!m).map(m => Number(m![1])).sort((a, b) => a - b);
}

/**
 * Adds an item to the newest archive file (starting a new one when it has 50 items) and then, as JSON Feed Archives
 * requires, to group-<kind>.json (dropping the oldest beyond 50). Published posts get the next JSON Feed Archives
 * index. Returns the archive number.
 */
export async function appendToLog(space: string, kind: LogKind, item: StoredItem): Promise<number> {
    const title = `${kind} of ${space}`;
    const archives = await listArchives(space, kind);
    let n = archives.length ? archives[archives.length - 1] : 1;
    let index: number | undefined;
    if (kind == 'published') {
        // The newest archive has the counter; there is none before the first post.
        index = (await readJson<FeedFile>(archivePath(space, kind, n)))?.nextIndex ?? 0;
        item = { ...item, _rssmention: { ...item._rssmention, index } };
    }
    let archived = await readItems(archivePath(space, kind, n));
    if (archived.length >= FEED_FILE_SIZE) {
        n++;
        archived = [];
    }
    await writeItems(archivePath(space, kind, n), [item, ...archived], `${title}, archive ${n}`, index === undefined ? undefined : index + 1);
    const current = await readItems(logPath(space, kind));
    await writeItems(logPath(space, kind), [item, ...current].slice(0, FEED_FILE_SIZE), title);
    if (kind == 'published') postsFeedChanged(space);
    return n;
}

export async function readArchiveFile(space: string, kind: LogKind, n: number): Promise<FeedFile> {
    return await readJson<FeedFile>(archivePath(space, kind, n)) ?? { version: JSON_FEED_VERSION, items: [] };
}

export async function readLog(space: string, kind: LogKind, archive?: number): Promise<StoredItem[]> {
    return readItems(archive === undefined ? logPath(space, kind) : archivePath(space, kind, archive));
}

/**
 * Applies `update` to the item with the given guid in the archives (only archive `archiveHint` if
 * given, all otherwise) and in group-<kind>.json. `update` returns the new item, or null to remove it.
 * Returns the item as it was before the update, if found.
 */
export async function updateInLog(space: string, kind: LogKind, guid: string, update: (item: StoredItem) => StoredItem | null,
                                  archiveHint?: number): Promise<StoredItem | undefined> {
    // JSON Feed Archives: the archive first, then the feed file
    const archives = archiveHint !== undefined ? [archiveHint] : (await listArchives(space, kind)).reverse();
    const files = [...archives.map(n => archivePath(space, kind, n)), logPath(space, kind)];
    let found: StoredItem | undefined;
    for (const file of files) {
        const data = await readJson<FeedFile>(file);
        const index = data?.items.findIndex(i => i.id == guid) ?? -1;
        if (!data || index < 0) continue;
        found ??= data.items[index];
        const updated = update(data.items[index]);
        if (updated) data.items[index] = updated;
        else data.items.splice(index, 1);
        await writeJson(file, data);
    }
    if (found && kind == 'published') postsFeedChanged(space);
    return found;
}

// Finds an item in group-<kind>.json or its archives (newest first).
export async function findInLog(space: string, kind: LogKind, guid: string, archiveHint?: number): Promise<StoredItem | undefined> {
    const current = (await readItems(logPath(space, kind))).find(i => i.id == guid);
    if (current) return current;
    const archives = archiveHint !== undefined ? [archiveHint] : (await listArchives(space, kind)).reverse();
    for (const n of archives) {
        const item = (await readItems(archivePath(space, kind, n))).find(i => i.id == guid);
        if (item) return item;
    }
    return undefined;
}

// ---- posts ----

export async function readPostMeta(space: string, postGuid: string): Promise<PostMeta | undefined> {
    return readJson<PostMeta>(path.join(postDir(space, postGuid), 'post.json'));
}

export async function writePostMeta(space: string, meta: PostMeta): Promise<void> {
    await writeJson(path.join(postDir(space, meta.guid), 'post.json'), meta);
    postsFeedChanged(space);
}

export async function postExists(space: string, postGuid: string): Promise<boolean> {
    return !!(await readPostMeta(space, postGuid));
}

export async function findPublishedPost(space: string, postGuid: string): Promise<StoredItem | undefined> {
    const meta = await readPostMeta(space, postGuid);
    return meta && findInLog(space, 'published', postGuid, meta.archive);
}

export async function updatePublishedPost(space: string, postGuid: string, update: (item: StoredItem) => StoredItem | null): Promise<StoredItem | undefined> {
    const meta = await readPostMeta(space, postGuid);
    return meta && updateInLog(space, 'published', postGuid, update, meta.archive);
}

// Removes a post with all its comments and mentions, also those waiting in the moderation queue.
export async function deletePost(space: string, postGuid: string): Promise<void> {
    await updatePublishedPost(space, postGuid, () => null);
    await fs.rm(postDir(space, postGuid), { recursive: true, force: true });
    await removeSources(space, postGuid);
    await removeFromQueue(space, i => isSelfOrDescendant(i.id, postGuid));
}

// ---- comments ----

export async function readComments(space: string, parentGuid: string, kind: 'published' | 'failed' = 'published'): Promise<StoredItem[]> {
    return readItems(commentsPath(space, parentGuid, kind));
}

export async function findComment(space: string, guid: string): Promise<StoredItem | undefined> {
    const parent = parentGuidOf(guid);
    return parent ? (await readComments(space, parent)).find(i => i.id == guid) : undefined;
}

export async function addFailedComment(space: string, parentGuid: string, item: StoredItem): Promise<void> {
    const file = commentsPath(space, parentGuid, 'failed');
    await writeItems(file, [item, ...await readItems(file)].slice(0, FEED_FILE_SIZE), `Failed replies to ${parentGuid}`);
}

// Publishes a comment and updates the counts in the post's metadata. Comments are kept oldest first.
export async function addPublishedComment(space: string, item: StoredItem): Promise<void> {
    const parent = parentGuidOf(item.id)!;
    const meta = (await readPostMeta(space, postGuidOf(item.id)))!;
    const file = commentsPath(space, parent, 'published');
    await writeItems(file, [...await readItems(file), item], `Replies to ${parent}`);
    meta.counts[parent] = (meta.counts[parent] ?? 0) + 1;
    meta.total++;
    await writePostMeta(space, meta);
}

export async function updateComment(space: string, guid: string, update: (item: StoredItem) => StoredItem): Promise<StoredItem | undefined> {
    const parent = parentGuidOf(guid)!;
    const file = commentsPath(space, parent, 'published');
    const items = await readItems(file);
    const index = items.findIndex(i => i.id == guid);
    if (index < 0) return undefined;
    const old = items[index];
    items[index] = update(old);
    await writeItems(file, items, `Replies to ${parent}`);
    return old;
}

export const isDeleted = (item: StoredItem | undefined) => !!item?._rssmention.deleted;

// What stays of a deleted comment with replies: its place in the thread.
function stubOf({ id, date_published, _rssmention: { kind, source, target, submittedAt } }: StoredItem): StoredItem {
    return {
        id,
        content_html: '<p><em>This comment was deleted.</em></p>',
        date_published,
        date_modified: time.now().toISOString(),
        authors: [{ name: '[deleted]' }],
        _rssmention: { kind, source, target, submittedAt, deleted: true },
    };
}

/**
 * Deletes a comment. One with replies is replaced with a stub, which keeps the replies and their addresses. One without
 * is removed, and so are the stubs above it that have no other replies. Returns false if there is no such comment, or
 * only its stub.
 */
export async function deleteComment(space: string, guid: string): Promise<boolean> {
    const comment = await findComment(space, guid);
    const meta = await readPostMeta(space, postGuidOf(guid));
    if (!comment || !meta || isDeleted(comment)) return false;
    await deleteReactions(space, meta, guid);
    if ((await readComments(space, guid)).length) {
        await updateComment(space, guid, stubOf);
        await writePostMeta(space, meta);
        // The review of the comment, and new replies that wait for a moderator: they can't be published anymore.
        await removeFromQueue(space, i => i.id == guid || parentGuidOf(i.id) == guid && !isReview(i) && !i._rssmention.edit);
        return true;
    }
    for (let gone = guid; ;) {
        const parent = parentGuidOf(gone)!;
        const left = (await readComments(space, parent)).filter(i => i.id != gone);
        await writeItems(commentsPath(space, parent, 'published'), left, `Replies to ${parent}`);
        for (const kind of ['published', 'failed'] as const) await fs.rm(commentsPath(space, gone, kind), { force: true });
        delete meta.counts[gone];
        meta.counts[parent] = left.length;
        meta.total = Math.max(0, meta.total - 1);
        await removeSources(space, gone);
        await removeFromQueue(space, i => isSelfOrDescendant(i.id, gone));
        if (left.length || !isDeleted(await findComment(space, parent))) break;
        gone = parent;
    }
    await writePostMeta(space, meta);
    return true;
}

// ---- mentions (feeds only), oldest first ----

function mentionsPath(space: string, postGuid: string, kind: 'published' | 'failed'): string {
    return path.join(postDir(space, postGuid), `mentions-${kind}.json`);
}

export async function readMentions(space: string, postGuid: string, kind: 'published' | 'failed' = 'published'): Promise<StoredItem[]> {
    return readItems(mentionsPath(space, postGuid, kind));
}

export async function findMention(space: string, guid: string): Promise<StoredItem | undefined> {
    const post = parentGuidOf(guid);
    return post && post == postGuidOf(guid) ? (await readMentions(space, post)).find(i => i.id == guid) : undefined;
}

export async function addFailedMention(space: string, item: StoredItem): Promise<void> {
    const file = mentionsPath(space, postGuidOf(item.id), 'failed');
    await writeItems(file, [item, ...await readItems(file)].slice(0, FEED_FILE_SIZE), 'Failed mentions');
}

export async function addPublishedMention(space: string, item: StoredItem): Promise<void> {
    const postGuid = postGuidOf(item.id);
    const meta = (await readPostMeta(space, postGuid))!;
    const file = mentionsPath(space, postGuid, 'published');
    await writeItems(file, [...await readItems(file), item], 'Mentions');
    meta.mentions = (meta.mentions ?? 0) + 1;
    if (meta.mentions >= SHARE_LIMIT) meta.sharesCapped = true;
    await writePostMeta(space, meta);
}

export async function updateMention(space: string, guid: string, update: (item: StoredItem) => StoredItem): Promise<StoredItem | undefined> {
    const file = mentionsPath(space, postGuidOf(guid), 'published');
    const items = await readItems(file);
    const index = items.findIndex(i => i.id == guid);
    if (index < 0) return undefined;
    const old = items[index];
    items[index] = update(old);
    await writeItems(file, items, 'Mentions');
    return old;
}

// Removes a mention. Returns true if it existed.
export async function deleteMention(space: string, guid: string): Promise<boolean> {
    const postGuid = postGuidOf(guid);
    const file = mentionsPath(space, postGuid, 'published');
    const items = await readItems(file);
    if (!items.some(i => i.id == guid)) return false;
    await writeItems(file, items.filter(i => i.id != guid), 'Mentions');
    await removeFromQueue(space, i => i.id == guid);
    const meta = await readPostMeta(space, postGuid);
    if (meta) {
        meta.mentions = Math.max(0, (meta.mentions ?? 1) - 1);
        await writePostMeta(space, meta);
    }
    await removeSources(space, guid);
    return true;
}

// ---- reactions, by post ----

function reactionsPath(space: string, postGuid: string): string {
    return path.join(postDir(space, postGuid), 'reactions.json');
}

export async function readReactions(space: string, postGuid: string): Promise<ReactionsFile> {
    return await readJson<ReactionsFile>(reactionsPath(space, postGuid)) ?? {};
}

function countReactions(byAccount: Record<string, StoredReaction> | undefined): Record<string, number> | undefined {
    const counts: Record<string, number> = {};
    for (const { emoji } of Object.values(byAccount ?? {}))
        counts[emoji] = (counts[emoji] ?? 0) + 1;
    return Object.keys(counts).length ? counts : undefined;
}

// Writes the reactions of a post, and their counts for `targets` into its metadata.
async function writeReactions(space: string, postGuid: string, all: ReactionsFile, targets: string[]): Promise<void> {
    await writeJson(reactionsPath(space, postGuid), all);
    const meta = await readPostMeta(space, postGuid);
    if (!meta) return;
    const counts = { ...meta.reactions };
    for (const target of targets) {
        const c = countReactions(all[target]);
        if (c) counts[target] = c;
        else delete counts[target];
    }
    const { reactions: _old, ...rest } = meta;
    await writePostMeta(space, { ...rest, ...(Object.keys(counts).length ? { reactions: counts } : {}) });
}

/**
 * Sets the reaction of `account` to the post or comment `target`, replacing its previous one, or removes it (`reaction`
 * undefined). Updates the counts in the post's metadata. Must be called inside withGroupLock.
 */
export async function setReaction(space: string, target: string, account: string, reaction?: StoredReaction): Promise<void> {
    const postGuid = postGuidOf(target);
    const all = await readReactions(space, postGuid);
    const byAccount = { ...all[target] };
    if (!reaction && !byAccount[account]) return;
    if (reaction) byAccount[account] = reaction;
    else delete byAccount[account];
    if (Object.keys(byAccount).length) all[target] = byAccount;
    else delete all[target];
    await writeReactions(space, postGuid, all, [target]);
}

/** Removes the reaction that the submission `guid` set, if it is still an account's reaction. Returns true if it was. */
export async function removeReactionOf(space: string, guid: string): Promise<boolean> {
    const target = parentGuidOf(guid);
    if (!target) return false;
    const all = await readReactions(space, postGuidOf(guid));
    const entry = Object.entries(all[target] ?? {}).find(([, r]) => r.guid == guid);
    if (entry) await setReaction(space, target, entry[0]);
    return !!entry;
}

// Removes the reactions to the comment `guid` from the post's reactions and from `meta`, which the caller writes.
async function deleteReactions(space: string, meta: PostMeta, guid: string): Promise<void> {
    const all = await readReactions(space, meta.guid);
    if (all[guid]) {
        delete all[guid];
        await writeJson(reactionsPath(space, meta.guid), all);
    }
    delete meta.reactions?.[guid];
    if (meta.reactions && !Object.keys(meta.reactions).length) delete meta.reactions;
}

// ---- source index ----

function sourcesPath(space: string): string {
    return path.join(spaceDir(space), 'sources.json');
}

export async function findSource(space: string, key: string): Promise<string | undefined> {
    return (await readJson<Record<string, string>>(sourcesPath(space)))?.[key];
}

export async function setSource(space: string, key: string, guid: string): Promise<void> {
    const sources = (await readJson<Record<string, string>>(sourcesPath(space))) ?? {};
    sources[key] = guid;
    await writeJson(sourcesPath(space), sources);
}

// Whether a submission got the guid, e.g. a reaction, which leaves no item of its own: such guids are not reused.
export async function isSourceGuid(space: string, guid: string): Promise<boolean> {
    return Object.values((await readJson<Record<string, string>>(sourcesPath(space))) ?? {}).includes(guid);
}

// Removes the index entries of an item and its descendants.
async function removeSources(space: string, guid: string): Promise<void> {
    const sources = await readJson<Record<string, string>>(sourcesPath(space));
    if (!sources) return;
    const kept = Object.fromEntries(Object.entries(sources).filter(([, g]) => !isSelfOrDescendant(g, guid)));
    if (Object.keys(kept).length != Object.keys(sources).length)
        await writeJson(sourcesPath(space), kept);
}

// ---- moderation queue, newest first ----

// Entries of a space's queue, at most; submissions that wait for a moderator, at most per source host.
export const MAX_QUEUE_ITEMS = 500;
export const MAX_QUEUE_ITEMS_PER_HOST = 20;

// Whether a queue entry is a published item to review, rather than a submission that waits.
export const isReview = (item: StoredItem) => item._rssmention.reviewUrl !== undefined;

function queuePath(space: string): string {
    return path.join(spaceDir(space), 'queue.json');
}

export async function readQueue(space: string): Promise<StoredItem[]> {
    return readItems(queuePath(space));
}

export async function findInQueue(space: string, guid: string): Promise<StoredItem | undefined> {
    return (await readQueue(space)).find(i => i.id == guid);
}

// The submission with the given guid that waits for a moderator, if any.
export async function findPending(space: string, guid: string): Promise<StoredItem | undefined> {
    return (await readQueue(space)).find(i => i.id == guid && !isReview(i));
}

// The waiting submission with the given source, if any.
export async function findQueuedSource(space: string, key: string): Promise<StoredItem | undefined> {
    return (await readQueue(space)).find(i => !isReview(i) && sameSource(i._rssmention.source, key));
}

function sameSource(source: string, key: string): boolean {
    try {
        return new URL(source).href == key;
    } catch {
        return false;
    }
}

const sourceHost = (item: StoredItem) => {
    try {
        return new URL(item._rssmention.source).hostname;
    } catch {
        return '';
    }
};

// Drops the oldest review entries until there is room for one more entry. Returns false if there is none.
function makeRoom(items: StoredItem[]): boolean {
    for (let i = items.length - 1; i >= 0 && items.length >= MAX_QUEUE_ITEMS; i--)
        if (isReview(items[i])) items.splice(i, 1);
    return items.length < MAX_QUEUE_ITEMS;
}

/**
 * Puts a submission that waits for a moderator into the queue, replacing an entry with the same guid, and
 * the oldest review entries if needed. Returns false if the queue is full of waiting submissions, in all
 * or from the item's source host. Must be called inside withGroupLock.
 */
export async function putInQueue(space: string, item: StoredItem): Promise<boolean> {
    const items = (await readQueue(space)).filter(i => i.id != item.id);
    const host = sourceHost(item);
    if (items.filter(i => !isReview(i) && sourceHost(i) == host).length >= MAX_QUEUE_ITEMS_PER_HOST || !makeRoom(items)) return false;
    await writeItems(queuePath(space), [item, ...items], 'Moderation queue');
    return true;
}

/**
 * Puts a review entry for the published item into the queue, replacing an entry with the same guid, and
 * the oldest review entries if needed. Returns false if the queue is full of waiting submissions. Must be
 * called inside withGroupLock.
 */
export async function putReviewInQueue(space: string, item: StoredItem, reviewUrl: string): Promise<boolean> {
    const items = (await readQueue(space)).filter(i => i.id != item.id);
    if (!makeRoom(items)) return false;
    await writeItems(queuePath(space), [{ ...item, _rssmention: { ...item._rssmention, reviewUrl } }, ...items], 'Moderation queue');
    return true;
}

// Removes the queued items that match. Returns them.
export async function removeFromQueue(space: string, match: (item: StoredItem) => boolean): Promise<StoredItem[]> {
    const items = await readQueue(space);
    const removed = items.filter(match);
    if (removed.length) await writeItems(queuePath(space), items.filter(i => !match(i)), 'Moderation queue');
    return removed;
}

// ---- tokens used by auto-moderation ----

function tokensPath(space: string): string {
    return path.join(spaceDir(space), 'moderation-tokens.json');
}

export async function tokensUsed(space: string, day: string): Promise<number> {
    const usage = await readJson<{ day: string, tokens: number }>(tokensPath(space));
    return usage?.day == day ? usage.tokens : 0;
}

export async function addTokensUsed(space: string, day: string, tokens: number): Promise<void> {
    await writeJson(tokensPath(space), { day, tokens: await tokensUsed(space, day) + tokens });
}
