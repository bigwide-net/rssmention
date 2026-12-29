// mentions for republished posts and comments: rssmention publishes them, so it notifies the
// people they share, quote or link (sharing cards, sent to the mention endpoint of the shared item's feed or of
// its author), answer (reply mentions to the author of the answered item, unless it has notifyReplies:
// false) and name (@host handles in the text). Endpoints are found in the domain's host-meta.json.
// Sending never delays publishing. Each account is notified at most once per item: failed deliveries
// are not retried, and edits and deletes notify no one again, so they can't be used to send repeatedly.
import { domainToASCII } from 'url';
import { getConfig, SpaceConfig } from './config';
import { decodeEntities, SharingCard, sharingCards } from './content';
import { MENTION_REL, parseFeed, SourceFeed } from './feed-parse';
import { FetchError, httpRequest } from './fetch';
import { parentGuidOf, postGuidOf } from './ids';
import { log as rootLog } from './log';
import { checkFeedPost, processorDeps, publishedItemUrl } from './processor';
import { time } from './server-common';
import { findComment, findPublishedPost, readPostMeta, SentMention, StoredItem, updateComment, updatePublishedPost, withGroupLock } from './storage';
import { parentRef } from './urls';

export { MENTION_REL };
// The Mentions RFC: senders should notify at most 20 accounts per post.
export const MAX_MENTIONED_ACCOUNTS = 20;
export const MAX_HOST_META_BYTES = 64 * 1024;
export const MAX_DISCOVERY_REDIRECTS = 3;
// host-meta.json is cached according to its max-age, for at most a day; failed discoveries for an hour.
export const DISCOVERY_DEFAULT_TTL_MS = 60 * 60 * 1000;
export const DISCOVERY_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const DISCOVERY_FAILURE_TTL_MS = 60 * 60 * 1000;

const log = rootLog.sub('notify');

export const notifyDeps = {
    discover: discoverEndpoint,
    post: postMention,
};

// ---- handles ----

// handles: @ and a host name with at least two labels, the last one starting with a letter. Not
// preceded by a letter, digit or one of ._-+/@ (e-mail addresses), not followed by a letter, digit,
// one of -_/@ (fediverse addresses, paths), or a dot and a letter or digit.
const HANDLE_RE = /(?<![\p{L}\p{N}._\-+/@])@((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}(?:[\p{L}\p{N}-]*[\p{L}\p{N}])?)(?![\p{L}\p{N}_\-/@]|\.[\p{L}\p{N}])/gu;

// The visible text of Comment HTML: without code and pre blocks, tags and attribute values.
function visibleText(html: string): string {
    return decodeEntities(html.replace(/<(pre|code)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]*>/g, ' '));
}

// The hosts named by handles in the title and the HTML content, in lower-case ASCII, each once.
export function findHandles(title: string | undefined, html: string): string[] {
    const hosts: string[] = [];
    for (const text of [title ?? '', visibleText(html)])
        for (const m of text.matchAll(HANDLE_RE)) {
            const host = domainToASCII(m[1].toLowerCase());
            if (host && !hosts.includes(host)) hosts.push(host);
        }
    return hosts;
}

// The host of a socialspec account (@host), lower-case.
// The host of a socialspec account, if it is a strict DNS host name of at most 253 characters (no port, path or other
// characters): it becomes the URL of the host-meta.json that is fetched, and is stored.
function accountHost(account: string | undefined): string | undefined {
    const host = account?.trim().replace(/^@/, '').toLowerCase();
    return host && host.length <= 253 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host) ? host : undefined;
}

// ---- recipients ----

// The author of the item a reply answers, and whether they want reply mentions.
async function answeredAuthor(space: SpaceConfig, parentGuid: string): Promise<{ host?: string, notify: boolean }> {
    if (parentGuid != postGuidOf(parentGuid) || space.type == 'group') {
        const parent = parentGuid != postGuidOf(parentGuid) ? await findComment(space.path, parentGuid) : await findPublishedPost(space.path, parentGuid);
        return { host: accountHost(parent?._source?.accounts?.socialspec), notify: parent?._rssmention.notifyReplies !== false };
    }
    // A post of a feed hosted elsewhere: its own account; else the feed's, unless the feed announces
    // submissions (the Mentions RFC: its posts may be by many people); then the owner's account from the config.
    const external = (await readPostMeta(space.path, parentGuid))?.external;
    if (external === undefined) return { notify: false };
    const found = await checkFeedPost(space, external);
    if ('failure' in found) return { notify: false };
    const account = found.item.ownSocialSpec ?? (found.feed.submissions ? space.socialSpec : found.feed.socialSpec);
    return { host: accountHost(account), notify: found.item.notifyReplies !== false };
}

// The id in an item address (feed URL + # + id), decoded (Sharing and Linking).
function itemIdOf(address: string): string | undefined {
    const i = address.indexOf('#');
    try {
        return i < 0 ? undefined : decodeURIComponent(address.substring(i + 1)) || undefined;
    } catch {
        return undefined;
    }
}

/**
 * The recipient of the notification for a card (Sharing and Linking, "Notifying the author", the Mentions RFC way): the
 * mention endpoint of the shared item's feed, else the mention endpoint of the author's domain, with the author's
 * account from the card's data-socialspec, else the item's own, else the feed's if the feed has no submissions.
 * The target is the card's item address; cards without one notify no one (rssmention sends no classic webmentions).
 */
async function cardRecipient(card: SharingCard): Promise<SentMention | undefined> {
    const target = card.feedHref;
    if (!target) return undefined;
    let feed: SourceFeed | undefined;
    try {
        const res = await processorDeps.fetchFeed(target.replace(/#.*$/, ''));
        if (res.status >= 200 && res.status < 300) feed = parseFeed(res.body);
    } catch (err: any) {
        log.info('Could not read the feed of {0}: {1}', target, err.message);
    }
    const id = itemIdOf(target);
    const item = id ? feed?.items.find(i => i.guid == id) : undefined;
    const host = accountHost(card.socialSpec) ?? accountHost(item?.ownSocialSpec ?? (feed && !feed.submissions ? feed.socialSpec : undefined));
    const endpoint = httpsEndpoint(feed?.mentionEndpoint);
    if (endpoint) return { host: host ?? new URL(target).hostname.toLowerCase(), target, endpoint };
    return host ? { host, target } : undefined;
}

/**
 * The mentions a published post or comment needs: one for the post of every share, quote and link card (Sharing and
 * Linking), a reply mention to the author of the item it answers, and a mention by name for every handle in its text.
 * Never its own author; each domain once, in this order (Sharing and Linking: a share or quote, else a link, else a
 * reply or a mention by name); at most MAX_MENTIONED_ACCOUNTS.
 */
export async function recipientsFor(space: SpaceConfig, item: StoredItem): Promise<SentMention[]> {
    const self = accountHost(item._source?.accounts?.socialspec);
    const result: SentMention[] = [];
    const addMention = (mention: SentMention) => {
        if (mention.host != self && !result.some(r => r.host == mention.host)) result.push(mention);
    };
    const add = (host: string, target: string) => addMention({ host, target });
    const cards = sharingCards(item.content_html ?? '').filter(c => c.feedHref).slice(0, MAX_MENTIONED_ACCOUNTS);
    const byKind = [...cards.filter(c => c.kind != 'link'), ...cards.filter(c => c.kind == 'link')];
    for (const recipient of await Promise.all(byKind.map(cardRecipient)))
        if (recipient) addMention(recipient);
    const parent = parentGuidOf(item.id);
    if (parent) {
        const answered = await answeredAuthor(space, parent);
        if (answered.host && answered.notify) {
            const meta = await readPostMeta(space.path, postGuidOf(parent));
            add(answered.host, parentRef(getConfig(), space, parent, 'json', meta?.external, meta?.archive));
        }
    }
    // A reply that also names an author who opted out of reply mentions notifies them by name.
    for (const host of findHandles(item.title, item.content_html))
        add(host, `https://${host}/`);
    return result.slice(0, MAX_MENTIONED_ACCOUNTS);
}

// ---- discovery and delivery ----

const discoveryCache = new Map<string, { endpoint?: string, expires: number }>();
const MAX_DISCOVERY_CACHE = 10_000;

export function clearDiscoveryCache(): void {
    discoveryCache.clear();
}

function maxAgeMs(cacheControl: string | undefined): number | undefined {
    const m = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(cacheControl ?? '');
    return m ? Number(m[1]) * 1000 : undefined;
}

// An endpoint URL, if it is an absolute https URL without credentials.
function httpsEndpoint(href: unknown): string | undefined {
    if (typeof href != 'string') return undefined;
    try {
        const url = new URL(href);
        return url.protocol == 'https:' && !url.username && !url.password ? url.href : undefined;
    } catch {
        return undefined;
    }
}

// The first link with the Mentions RFC relation in the JSON form of host-meta, if it is an absolute https URL.
export function mentionEndpointOf(hostMeta: any): string | undefined {
    const links = Array.isArray(hostMeta?.links) ? hostMeta.links : [];
    return httpsEndpoint(links.find((l: any) => l && typeof l == 'object' && l.rel == MENTION_REL)?.href);
}

/**
 * Finds the mention endpoint of a domain in https://<host>/.well-known/host-meta.json. HTTPS only, at
 * most 3 redirects to HTTPS URLs. Returns undefined if the domain accepts no mentions.
 */
export async function discoverEndpoint(host: string): Promise<string | undefined> {
    const now = time.now().getTime();
    const cached = discoveryCache.get(host);
    if (cached && cached.expires > now) return cached.endpoint;
    let endpoint: string | undefined, ttl = DISCOVERY_FAILURE_TTL_MS;
    try {
        let url = new URL(`https://${host}/.well-known/host-meta.json`);
        for (let redirects = 0; ; redirects++) {
            const res = await httpRequest(url, { headers: { Accept: 'application/json' }, maxBytes: MAX_HOST_META_BYTES });
            if (res.location !== undefined) {
                if (redirects >= MAX_DISCOVERY_REDIRECTS) throw new FetchError('Too many redirects');
                url = new URL(res.location, url);
                if (url.protocol != 'https:') throw new FetchError('Redirect to a non-HTTPS URL');
                continue;
            }
            if (res.status >= 200 && res.status < 300) {
                endpoint = mentionEndpointOf(JSON.parse(res.body));
                if (endpoint) ttl = Math.min(maxAgeMs(res.headers['cache-control']) ?? DISCOVERY_DEFAULT_TTL_MS, DISCOVERY_MAX_TTL_MS);
            }
            break;
        }
    } catch (err: any) {
        log.info('No mention endpoint for {0}: {1}', host, err.message);
    }
    if (discoveryCache.size >= MAX_DISCOVERY_CACHE)
        for (const [key, entry] of discoveryCache)
            if (entry.expires <= now) discoveryCache.delete(key);
    if (discoveryCache.size >= MAX_DISCOVERY_CACHE) discoveryCache.delete(discoveryCache.keys().next().value!);
    discoveryCache.set(host, { endpoint, expires: now + ttl });
    return endpoint;
}

// Sends one webmention. Returns the HTTP status, 0 for a network error.
export async function postMention(endpoint: string, source: string, target: string): Promise<number> {
    try {
        const res = await httpRequest(new URL(endpoint), {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ source, target }).toString(),
            maxBytes: MAX_HOST_META_BYTES,
        });
        return res.status;
    } catch (err: any) {
        log.info('Could not send mention to {0}: {1}', endpoint, err.message);
        return 0;
    }
}

// Pending deliveries, for tests.
const inFlight = new Set<Promise<void>>();

function track(promise: Promise<void>): void {
    const p = promise.catch(err => log.exception(err)).finally(() => inFlight.delete(p));
    inFlight.add(p);
}

export async function whenNotified(): Promise<void> {
    while (inFlight.size) await Promise.all([...inFlight]);
}

// Sends one mention, once: failures are logged, not retried.
async function deliver(source: string, mention: SentMention): Promise<void> {
    const endpoint = mention.endpoint ?? await notifyDeps.discover(mention.host);
    if (!endpoint) return;
    const status = await notifyDeps.post(endpoint, source, mention.target);
    if (status >= 200 && status < 300) log.info('Sent mention of {0} to {1}', source, mention.host);
    else log.info('Mention of {0} to {1} failed with HTTP {2}', source, mention.host, status);
}

// ---- entry points ----

async function findPublishedItem(space: SpaceConfig, guid: string): Promise<StoredItem | undefined> {
    return parentGuidOf(guid) ? findComment(space.path, guid) : findPublishedPost(space.path, guid);
}

async function storeMentioned(space: SpaceConfig, guid: string, mentioned: SentMention[]): Promise<void> {
    const update = (item: StoredItem): StoredItem => {
        const { mentioned: _old, ...internal } = item._rssmention;
        return { ...item, _rssmention: { ...internal, ...(mentioned.length ? { mentioned } : {}) } };
    };
    await withGroupLock(space.path, () => parentGuidOf(guid) ? updateComment(space.path, guid, update) : updatePublishedPost(space.path, guid, update));
}

/**
 * After a post or comment was published or changed: notifies the accounts it answers or names that it
 * hasn't notified before (`previous`, the accounts of its earlier versions), and records them. Each
 * account is notified at most once per item, and at most MAX_MENTIONED_ACCOUNTS over all versions.
 */
export function notifyPublished(space: SpaceConfig, guid: string, previous: SentMention[] = []): void {
    // Restricted Feeds: others couldn't read the comments of a restricted feed, and would learn who comments there.
    if (!getConfig().sendMentions || space.proxy?.restricted) return;
    track((async () => {
        const item = await findPublishedItem(space, guid);
        if (!item || item._rssmention.kind == 'mention') return;
        const added = (await recipientsFor(space, item))
            .filter(r => !previous.some(p => p.host == r.host))
            .slice(0, Math.max(0, MAX_MENTIONED_ACCOUNTS - previous.length));
        await storeMentioned(space, guid, [...previous, ...added]);
        if (!added.length) return;
        const source = await publishedItemUrl(space, guid);
        for (const mention of added) track(deliver(source, mention));
    })());
}
