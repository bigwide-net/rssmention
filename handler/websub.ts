// The WebSub hubs (lib/websub.ts) on the server: POST /websub (the groups' posts feeds) and
// /comments/<feed>/websub (feeds published elsewhere, and proxies), verification after the response, and the
// notifications. A group's posts feed is distributed after it changed; a feed published elsewhere after its
// publisher called /comments/<feed>/websub/publish, fetched from its URL; a proxy's feed after that call, after
// polling its source (without websubToken), or after its comments changed, fetched from its source. Changes are collected for
// `websubTiming.delayMs`, so that a burst of writes or calls sends one notification per feed, and a feed
// whose content is the same as at its last notification sends none.
import { createHash } from 'crypto';
import { Config, getConfig, SpaceConfig } from '../lib/config';
import { InvalidRequestError, NotFoundError } from '../lib/exceptions';
import { log as rootLog, LogContext } from '../lib/log';
import { authenticateBearer, IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { onPostsFeedChange, withGroupLock } from '../lib/storage';
import { FeedView } from '../lib/render';
import { postsFeedUrl, proxyFeedUrl } from '../lib/urls';
import { proxiedFeed } from '../lib/proxy';
import { distribute, feedHub, groupsHub, Hub, HubError, hubRequest, hubUrl, subscriptions, topicOf, verifyIntent, websubDeps } from '../lib/websub';
import { CONTENT_TYPES, postsFeedView, renderFeed } from './feeds';
import { getSpace } from './mention';

const log = rootLog.sub('websub');

export const websubTiming = { delayMs: 2000 };

// Work that runs after a response: verifications and notifications.
const running = new Set<Promise<unknown>>();

function track(work: Promise<unknown>) {
    const done = work.catch(err => log.exception(err)).finally(() => running.delete(done));
    running.add(done);
}

// The hub that a request addresses: /websub or /comments/<feed>/websub.
function requestHub(config: Config, event: IncomingHttpRequest): Hub {
    if (!config.websub.enabled) throw new NotFoundError('There is no WebSub hub');
    if (event.pathParameters.feed === undefined) return groupsHub(config);
    const hub = feedHub(config, getSpace(event));
    if (!hub) throw new NotFoundError('This feed has no WebSub hub');
    return hub;
}

// POST /websub, /comments/<feed>/websub: checks a subscription request, answers 202 and verifies it after the response.
export async function hubHandler(_log: LogContext, event: IncomingHttpRequest) {
    const config = getConfig();
    const intent = await hubRequest(config, requestHub(config, event), event.headers['content-type'], event.body, event.headers['user-agent']);
    track(verifyIntent(config, intent));
    event.responseStatus = 202;
    return new RawResponse('The request will be verified at the callback.\n', 'text/plain; charset=utf-8');
}

// GET /websub, /comments/<feed>/websub
export async function hubGetHandler(_log: LogContext, event: IncomingHttpRequest) {
    requestHub(getConfig(), event);
    throw new HubError(405, 'method_not_allowed', 'Send subscription requests with POST', { Allow: 'POST' });
}

// A proxy's topic for a URL: one of its proxy URLs, or the source URL of that format.
function proxyTopic(config: Config, space: SpaceConfig, hub: Hub, url: string): string | undefined {
    const format = (['xml', 'json'] as const).find(f => space.proxy!.sources[f] == url);
    return topicOf(hub, url) ?? (format && proxyFeedUrl(config, space, format));
}

/**
 * POST /comments/<feed>/websub/publish, with `Authorization: Bearer <websubToken>`: the publisher says that
 * the feed changed. `hub.url` (or `url`), form-encoded or JSON, names one of the feed's URLs (for a proxy, a
 * proxy URL or its source); without, all changed. The hub fetches them from their URLs (a proxy: from its
 * sources) and sends them to their subscribers. 404 for proxies without websubToken, which are polled.
 */
export async function hubPublishHandler(_log: LogContext, event: IncomingHttpRequest) {
    const config = getConfig();
    const hub = requestHub(config, event);
    const space = getSpace(event);
    if (!space.websubToken) throw new NotFoundError('This feed has no publish endpoint: its source is polled');
    authenticateBearer(event, space.websubToken);
    const url = event.body?.['hub.url'] ?? event.body?.url;
    let topics = hub.topics;
    if (url !== undefined) {
        const topic = typeof url != 'string' ? undefined : space.proxy ? proxyTopic(config, space, hub, url) : topicOf(hub, url);
        if (!topic) throw new InvalidRequestError(`hub.url must be one of the feeds of this hub: ${hub.topics.join(', ')}`);
        topics = [topic];
    }
    if (space.proxy) scheduleProxy(hub, space.id, topics);
    else for (const topic of topics) schedule('feed ' + topic, () => notifyFeed(hub.url, topic));
    event.responseStatus = 202;
    return { message: 'The subscribers will be notified.', topics };
}

// ---- notifications ----

// Pending notifications, by what they notify of: a group's space path, or 'feed ' + topic.
const pending = new Map<string, () => Promise<void>>();
let timer: NodeJS.Timeout | undefined;
// varDir + topic -> hash of the content last sent
const lastSent = new Map<string, string>();

function schedule(key: string, work: () => Promise<void>) {
    pending.set(key, work);
    timer ??= setTimeout(flush, websubTiming.delayMs);
    timer.unref?.();
}

// A group's posts feed, and the feed of a proxy, whose posts show their comment, reaction and share counts.
onPostsFeedChange(path => {
    const config = getConfig();
    if (!config.websub.enabled) return;
    const group = Object.values(config.groups).find(g => g.path == path);
    if (group) schedule(path, () => notifyGroup(group.path));
    const proxy = Object.values(config.feedComments).find(s => s.path == path && s.proxy);
    const hub = proxy && feedHub(config, proxy);
    if (hub) scheduleProxy(hub, proxy.id, hub.topics);
});

function scheduleProxy(hub: Hub, id: string, topics: string[]) {
    for (const topic of topics) schedule('proxy ' + topic, () => notifyProxy(hub.url, id, topic));
}

/** Proxies without websubToken: fetches the source of a proxy, and sends a changed feed to its subscribers. */
export function pollProxy(id: string) {
    const config = getConfig();
    const space = config.feedComments[id];
    const hub = config.websub.enabled && space?.proxy?.pollMinutes ? feedHub(config, space) : undefined;
    if (hub) scheduleProxy(hub, id, hub.topics);
}

/** Polls the sources of the proxies without websubToken, each every `pollMinutes`. */
export function startProxyPolling(): NodeJS.Timeout[] {
    return Object.values(getConfig().feedComments).filter(s => s.proxy?.pollMinutes)
        .map(s => setInterval(() => pollProxy(s.id), s.proxy!.pollMinutes! * 60_000).unref());
}

function flush() {
    clearTimeout(timer);
    timer = undefined;
    const work = [...pending.values()];
    pending.clear();
    track(withGroupLock('#websub-notify', async () => {
        for (const w of work) await w();
    }));
}

// Sends a topic's content to its subscribers, unless it is what they got last time.
async function send(config: Config, hub: string, topic: string, body: string, contentType: string) {
    const key = config.varDir + ' ' + topic, hash = createHash('sha256').update(body).digest('hex');
    if (lastSent.get(key) == hash) return;
    lastSent.set(key, hash);
    await distribute(hub, topic, body, contentType);
}

async function notifyGroup(space: string) {
    const config = getConfig();
    const group = Object.values(config.groups).find(g => g.path == space);
    if (!group) return;
    let view: FeedView | undefined;
    for (const format of ['json', 'xml'] as const) {
        const topic = postsFeedUrl(config, group, format);
        if (!(await subscriptions(topic)).length) continue;
        view ??= await postsFeedView(group);
        await send(config, hubUrl(config), topic, renderFeed(format, view), CONTENT_TYPES[format]);
    }
}

async function notifyFeed(hub: string, topic: string) {
    if (!(await subscriptions(topic)).length) return;
    let res;
    try {
        res = await websubDeps.fetchFeed(topic);
    } catch (err: any) {
        log.warning('Fetching {0} for its subscribers failed: {1}', topic, err?.message ?? String(err));
        return;
    }
    if (res.status != 200) {
        log.warning('Fetching {0} for its subscribers failed: HTTP {1}', topic, res.status);
        return;
    }
    const contentType = res.contentType ?? CONTENT_TYPES[res.body.trimStart().startsWith('{') ? 'json' : 'xml'];
    await send(getConfig(), hub, topic, res.body, contentType);
}

// A proxy's feed, made from its source fetched anew, if the topic has subscribers.
async function notifyProxy(hub: string, id: string, topic: string) {
    if (!(await subscriptions(topic)).length) return;
    const config = getConfig();
    const space = config.feedComments[id];
    const format = (['xml', 'json'] as const).find(f => space?.proxy?.sources[f] && proxyFeedUrl(config, space, f) == topic);
    if (!format) return;
    let body;
    try {
        body = await proxiedFeed(config, space, format, true);
    } catch (err: any) {
        log.warning('Proxying {0} for its subscribers failed: {1}', topic, err?.message ?? String(err));
        return;
    }
    await send(config, hub, topic, body, CONTENT_TYPES[format]);
}

// Sends pending notifications at once and waits until all work after responses is done (tests, shutdown).
export async function websubIdle() {
    while (timer || running.size) {
        if (timer) flush();
        await Promise.all(running);
    }
}
