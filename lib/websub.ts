/**
 * WebSub hubs (https://www.w3.org/TR/websub/), after PUPS' (pups-feeds' websub.ts):
 *
 * - /websub for the groups' posts feeds, JSON Feed and RSS: no archives, no comment feeds. Comment counts
 *   are part of the posts feed, so a new comment changes it too. While the hub is on, posts feeds name it in
 *   `hubs` (JSON Feed), `atom:link rel="hub"` (RSS) and `Link: <hub>; rel="hub", <feed>; rel="self"`.
 * - /comments/<feed>/websub for the feeds of a feedComments entry with a `websubToken`, which are published
 *   elsewhere and name the hub themselves. Their publisher calls /comments/<feed>/websub/publish with the
 *   token after a change; the hub then fetches the feed from its configured URL and distributes it.
 * - /comments/<feed>/websub for the proxy URLs of a proxy (lib/proxy.ts), which name the hub. The hub learns
 *   of changes from the publisher's call with its `websubToken`, or, without, by fetching the source every
 *   `pollMinutes`; and from new comments, reactions and mentions, whose counts the proxied feed shows.
 * - Subscribing: the hub checks the request, answers `202`, and verifies the intent after the response with
 *   the GET of WebSub ("Verifying intent"). Leases are at most 10 days.
 * - Distribution: each subscriber gets the feed in a POST, signed with X-Hub-Signature if it gave a secret
 *   (WebSub "Content Distribution"). A subscriber that answers `410` is removed; other failures change nothing.
 * - Limits: at most `websub.maxSubscribers` subscriptions over all feeds, and 5 per callback host and feed.
 *   Callbacks on trusted domains (well-known cloud feed readers) are accepted beyond the total. The
 *   callback's domain, unlike a User-Agent or an address, can't be faked: the hub calls the callback, and it
 *   must echo a random challenge.
 *
 * The subscriptions are kept in $RSSMENTION_VAR/websub.json.
 */
import { createHmac, randomBytes } from 'crypto';
import path from 'path';
import { Config, getConfig, SpaceConfig } from './config';
import { HttpError } from './exceptions';
import { fetchFeed, httpRequest } from './fetch';
import { log as rootLog } from './log';
import { cleanLine, hasForbiddenChars } from './sanitize';
import { readJson, withGroupLock, writeJson } from './storage';
import { ownOrigins, postsFeedUrl, proxyFeedUrl, spaceBaseUrl } from './urls';

export const HUB_PATH = '/websub';
// Subscriptions per callback host and feed.
export const MAX_PER_HOST = 5;
// Leases, in seconds: what a subscriber asks for, within these bounds; without, the longest.
export const MIN_LEASE = 3600;
export const MAX_LEASE = 10 * 24 * 3600;
// WebSub: hub.secret must be less than 200 bytes.
export const MAX_SECRET_BYTES = 199;
export const MAX_CALLBACK = 2048;
const VERIFY_TIMEOUT = 10_000;
const PING_TIMEOUT = 5_000;
// Notifications sent at the same time.
export const PING_CONCURRENCY = 8;

const log = rootLog.sub('websub');

export const websubDeps = {
    request: httpRequest,
    // the feeds of feed hubs, fresh from their publisher, past caches
    fetchFeed: (url: string) => fetchFeed(url, { 'Cache-Control': 'no-cache' }),
    now: () => Date.now(),
};

// A hub: its URL and the URLs of its topics.
export interface Hub {
    url: string;
    topics: string[];
}

export const hubUrl = (config: Config) => config.baseUrl + HUB_PATH;

// The hub of the groups' posts feeds.
export const groupsHub = (config: Config): Hub => ({
    url: hubUrl(config),
    topics: Object.values(config.groups).flatMap(g => (['json', 'xml'] as const).map(f => postsFeedUrl(config, g, f))),
});

// The hub of a feed space: of the feeds of a feedComments entry if it has a websubToken, of the proxy URLs of a
// proxy if it adds the hub (add.websub).
export function feedHub(config: Config, space: SpaceConfig): Hub | undefined {
    if (space.type != 'feed') return undefined;
    const url = spaceBaseUrl(config, space) + HUB_PATH, proxy = space.proxy;
    if (proxy) return proxy.add.websub ? { url, topics: (['xml', 'json'] as const).filter(f => proxy.sources[f]).map(f => proxyFeedUrl(config, space, f)) } : undefined;
    return space.websubToken ? { url, topics: space.feeds! } : undefined;
}

// The Link header of a topic: the hub and the topic itself (WebSub "Discovery").
export const hubLinks = (hub: string, topic: string) => `<${hub}>; rel="hub", <${topic}>; rel="self"`;

// Whether a callback host is one of the trusted domains or below one.
export const isTrustedHost = (host: string, domains: string[]) => domains.some(d => host == d || host.endsWith('.' + d));

// The topic that `url` names, normalized, if it is one of the hub's.
export function topicOf(hub: Hub, url: string): string | undefined {
    try {
        const href = new URL(url).href;
        return hub.topics.includes(href) ? href : undefined;
    } catch {
        return undefined;
    }
}

export interface Subscription {
    // the feed's URL
    topic: string;
    callback: string;
    // the callback's host, lower-case
    host: string;
    secret?: string;
    // ms since the epoch
    expiresAt: number;
    createdAt: number;
    // the User-Agent of the latest subscription request, and when it was verified (for the dashboard)
    userAgent?: string;
    renewedAt?: number;
}

export const MAX_USER_AGENT = 512;

// ---- store ----

const storePath = () => path.join(getConfig().varDir, 'websub.json');
const LOCK = '#websub';

// The subscriptions as last read or written, for the varDir they belong to.
let cache: { file: string, subs: Subscription[] } | undefined;

async function allSubscriptions(): Promise<Subscription[]> {
    const file = storePath();
    if (cache?.file != file)
        cache = { file, subs: (await readJson<{ subscriptions: Subscription[] }>(file))?.subscriptions ?? [] };
    return cache.subs;
}

// The subscriptions that haven't expired, of one topic or of all.
export async function subscriptions(topic?: string): Promise<Subscription[]> {
    const now = websubDeps.now();
    return (await allSubscriptions()).filter(s => s.expiresAt > now && (topic === undefined || s.topic == topic));
}

// Changes the subscriptions, dropping expired ones. Serialized.
function changeSubscriptions(change: (subs: Subscription[]) => Subscription[]): Promise<void> {
    return withGroupLock(LOCK, async () => {
        const now = websubDeps.now();
        const subs = change((await allSubscriptions()).filter(s => s.expiresAt > now));
        await writeJson(storePath(), { subscriptions: subs });
        cache = { file: storePath(), subs };
    });
}

const removeSubscription = (topic: string, callback: string) =>
    changeSubscriptions(subs => subs.filter(s => s.topic != topic || s.callback != callback));

// ---- subscription requests ----

// A refused request: the hub answers with the status and an error code.
export class HubError extends HttpError {
    constructor(status: number, public code: string, message: string, headers?: Record<string, string>) {
        super('WebSub', status, message, { error: code }, headers);
    }
}

// A request the hub accepted, to verify after the response.
export interface Intent {
    mode: 'subscribe' | 'unsubscribe';
    topic: string;
    callback: string;
    host: string;
    // seconds
    lease: number;
    secret?: string;
    userAgent?: string;
}

// The hosts of this server: its base URLs and its forums. The hub doesn't call them.
const ownHosts = (config: Config) => [...ownOrigins(config).map(o => new URL(o).hostname), ...config.forums.map(f => f.host)];

// The host of a callback URL, if the hub may call it: http(s), no credentials, no fragment, not this server.
export function callbackHost(config: Config, callback: string): string | undefined {
    if (callback.length > MAX_CALLBACK || /[\s#]/.test(callback) || hasForbiddenChars(callback) || !/^https?:\/\//i.test(callback)) return undefined;
    let url: URL;
    try {
        url = new URL(callback);
    } catch {
        return undefined;
    }
    const host = url.hostname.toLowerCase();
    return url.username || url.password || !host || ownHosts(config).includes(host) ? undefined : host;
}

const field = (form: Record<string, unknown>, name: string) => typeof form[name] == 'string' ? form[name] as string : undefined;

/**
 * Checks a subscription request (WebSub "Subscriber Sends Subscription Request"), a form-encoded POST, as
 * Express parsed it. Returns the intent to verify after answering `202`. Throws HubError.
 */
export async function hubRequest(config: Config, hub: Hub, contentType: string | undefined, form: Record<string, unknown> | undefined,
    userAgent?: string): Promise<Intent> {
    if ((contentType ?? '').split(';')[0].trim().toLowerCase() != 'application/x-www-form-urlencoded' || !form)
        throw new HubError(415, 'unsupported_type', 'Send the request form-encoded (application/x-www-form-urlencoded)');
    const mode = field(form, 'hub.mode');
    if (mode != 'subscribe' && mode != 'unsubscribe') throw new HubError(400, 'invalid_request', 'hub.mode must be subscribe or unsubscribe');
    const callback = field(form, 'hub.callback') ?? '';
    const host = callbackHost(config, callback);
    if (!host)
        throw new HubError(400, 'invalid_request', `hub.callback must be an http or https URL of another host, at most ${MAX_CALLBACK} characters, without a fragment`);
    const topic = topicOf(hub, field(form, 'hub.topic') ?? '');
    if (!topic) throw new HubError(400, 'invalid_request', `hub.topic must be one of the feeds of this hub: ${hub.topics.join(', ')}`);
    const lease = field(form, 'hub.lease_seconds');
    if (lease !== undefined && !/^\d{1,10}$/.test(lease)) throw new HubError(400, 'invalid_request', 'hub.lease_seconds must be a number of seconds');
    const secret = field(form, 'hub.secret');
    if (secret !== undefined && (Buffer.byteLength(secret) > MAX_SECRET_BYTES || !/^[\x20-\x7e]*$/.test(secret)))
        throw new HubError(400, 'invalid_request', `hub.secret must be printable ASCII, less than ${MAX_SECRET_BYTES + 1} bytes`);
    const intent: Intent = {
        mode, topic, callback, host,
        lease: lease === undefined ? MAX_LEASE : Math.min(MAX_LEASE, Math.max(MIN_LEASE, Number(lease))),
        ...(mode == 'subscribe' && secret ? { secret } : {}),
        ...(userAgent ? { userAgent: cleanLine(userAgent, MAX_USER_AGENT) } : {}),
    };
    const full = mode == 'subscribe' && noRoom(config, await subscriptions(), intent);
    if (full) throw full;
    return intent;
}

// The 403 to answer if a new subscription would exceed a limit, given the active ones. Renewals always pass.
function noRoom(config: Config, subs: Subscription[], i: Intent): HubError | undefined {
    if (subs.some(s => s.topic == i.topic && s.callback == i.callback)) return undefined;
    if (subs.filter(s => s.topic == i.topic && s.host == i.host).length >= MAX_PER_HOST)
        return new HubError(403, 'too_many_subscriptions', `${i.host} has ${MAX_PER_HOST} subscriptions to this feed already`);
    if (!isTrustedHost(i.host, config.websub.trustedDomains) && subs.length >= config.websub.maxSubscribers)
        return new HubError(403, 'subscriber_limit', 'This hub takes no more subscribers. Poll the feed instead.');
    return undefined;
}

const isOk = (status: number) => status >= 200 && status < 300;

/**
 * Verifies an intent (WebSub "Hub Verifies Intent of the Subscriber"): the callback must echo the challenge.
 * Then the subscription is stored, renewed or removed; a new one only if there is still room. Returns whether
 * it worked. Never throws.
 */
export async function verifyIntent(config: Config, i: Intent): Promise<boolean> {
    const challenge = randomBytes(24).toString('hex');
    const query = new URLSearchParams({
        'hub.mode': i.mode, 'hub.topic': i.topic, 'hub.challenge': challenge, ...(i.mode == 'subscribe' ? { 'hub.lease_seconds': String(i.lease) } : {}),
    });
    let reason: string | undefined;
    try {
        const res = await websubDeps.request(new URL(i.callback + (i.callback.includes('?') ? '&' : '?') + query),
            { headers: { Accept: 'text/plain, */*' }, maxBytes: 1024, timeoutMs: VERIFY_TIMEOUT });
        if (!isOk(res.status)) reason = `HTTP ${res.status}`;
        else if (res.body.trim() != challenge) reason = 'wrong challenge';
    } catch (err: any) {
        reason = err?.message ?? String(err);
    }
    if (reason) {
        log.info('{0} of {1} to {2} not verified: {3}', i.mode, i.host, i.topic, reason);
        return false;
    }
    try {
        if (i.mode == 'unsubscribe') {
            await removeSubscription(i.topic, i.callback);
            log.info('{0} unsubscribed from {1}', i.host, i.topic);
            return true;
        }
        let renewed = false;
        let refused: string | undefined;
        await changeSubscriptions(subs => {
            refused = noRoom(config, subs, i)?.code;
            if (refused) return subs;
            const now = websubDeps.now();
            const old = subs.find(s => s.topic == i.topic && s.callback == i.callback);
            renewed = !!old;
            return [
                ...subs.filter(s => s != old),
                {
                    topic: i.topic, callback: i.callback, host: i.host, ...(i.secret ? { secret: i.secret } : {}), expiresAt: now + i.lease * 1000,
                    createdAt: old?.createdAt ?? now, ...(i.userAgent ? { userAgent: i.userAgent } : {}), renewedAt: now,
                },
            ];
        });
        if (refused) {
            log.info('{0} refused for {1}: {2}', i.topic, i.host, refused);
            return false;
        }
        log.info('{0} {1} to {2} for {3}s{4}', i.host, renewed ? 'renewed its subscription' : 'subscribed', i.topic, i.lease,
            isTrustedHost(i.host, config.websub.trustedDomains) ? ' (trusted)' : '');
        return true;
    } catch (err: any) {
        log.error('Storing the subscription of {0} to {1} failed: {2}', i.host, i.topic, err?.message ?? String(err));
        return false;
    }
}

// ---- distribution ----

// The X-Hub-Signature of a body (WebSub "Authenticated Content Distribution").
export const signature = (secret: string, body: string) => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

export type PingResult = 'sent' | 'gone' | 'failed';

// Sends the topic's new content to a subscriber.
export async function ping(hub: string, sub: Pick<Subscription, 'topic' | 'callback' | 'secret'>, body: string, contentType: string): Promise<PingResult> {
    try {
        const res = await websubDeps.request(new URL(sub.callback), {
            method: 'POST',
            body,
            maxBytes: 4096,
            timeoutMs: PING_TIMEOUT,
            headers: { 'Content-Type': contentType, Link: hubLinks(hub, sub.topic), ...(sub.secret ? { 'X-Hub-Signature': signature(sub.secret, body) } : {}) },
        });
        return isOk(res.status) ? 'sent' : res.status == 410 ? 'gone' : 'failed';
    } catch {
        return 'failed';
    }
}

/**
 * Sends a topic's new content to all its subscribers, `PING_CONCURRENCY` at a time, and removes those that
 * are gone. `hub` is the hub's URL. Returns the results in the subscribers' order.
 */
export async function distribute(hub: string, topic: string, body: string, contentType: string): Promise<PingResult[]> {
    const subs = await subscriptions(topic);
    const results: PingResult[] = [];
    for (let i = 0; i < subs.length; i += PING_CONCURRENCY)
        results.push(...await Promise.all(subs.slice(i, i + PING_CONCURRENCY).map(s => ping(hub, s, body, contentType))));
    const gone = subs.filter((_s, i) => results[i] == 'gone');
    if (gone.length) await changeSubscriptions(all => all.filter(s => !gone.some(g => g.topic == s.topic && g.callback == s.callback)));
    if (subs.length)
        log.info('{0}: notified {1} of {2} subscribers{3}', topic, results.filter(r => r == 'sent').length, subs.length, gone.length ? `, ${gone.length} gone` : '');
    return results;
}
