// The WebSub hub (lib/websub.ts) on the server: POST /websub, verification after the response, and the
// notifications after a posts feed changed. Changes are collected for `websubTiming.delayMs`, so that a
// burst of writes (a post, its metadata, its comment counts) sends one notification per feed, and a feed
// whose content is the same as at its last notification sends none.
import { createHash } from 'crypto';
import { getConfig } from '../lib/config';
import { NotFoundError } from '../lib/exceptions';
import { log as rootLog, LogContext } from '../lib/log';
import { IncomingHttpRequest, RawResponse } from '../lib/server-common';
import { onPostsFeedChange, withGroupLock } from '../lib/storage';
import { FeedView } from '../lib/render';
import { postsFeedUrl } from '../lib/urls';
import { distribute, HubError, hubRequest, subscriptions, verifyIntent } from '../lib/websub';
import { CONTENT_TYPES, postsFeedView, renderFeed } from './feeds';

const log = rootLog.sub('websub');

export const websubTiming = { delayMs: 2000 };

// Work that runs after a response: verifications and notifications.
const running = new Set<Promise<unknown>>();

function track(work: Promise<unknown>) {
    const done = work.catch(err => log.exception(err)).finally(() => running.delete(done));
    running.add(done);
}

// POST /websub: checks a subscription request, answers 202 and verifies it after the response.
export async function hubHandler(_log: LogContext, event: IncomingHttpRequest) {
    const config = getConfig();
    if (!config.websub.enabled) throw new NotFoundError('There is no WebSub hub');
    const intent = await hubRequest(config, event.headers['content-type'], event.body);
    track(verifyIntent(config, intent));
    event.responseStatus = 202;
    return new RawResponse('The request will be verified at the callback.\n', 'text/plain; charset=utf-8');
}

// GET /websub
export async function hubGetHandler() {
    if (!getConfig().websub.enabled) throw new NotFoundError('There is no WebSub hub');
    throw new HubError(405, 'method_not_allowed', 'Send subscription requests with POST', { Allow: 'POST' });
}

// ---- notifications ----

const changed = new Set<string>();
let timer: NodeJS.Timeout | undefined;
// varDir + topic -> hash of the content last sent
const lastSent = new Map<string, string>();

onPostsFeedChange(space => {
    if (!getConfig().websub.enabled) return;
    changed.add(space);
    timer ??= setTimeout(flush, websubTiming.delayMs);
    timer.unref?.();
});

function flush() {
    clearTimeout(timer);
    timer = undefined;
    const spaces = [...changed];
    changed.clear();
    track(withGroupLock('#websub-notify', () => notify(spaces)));
}

async function notify(spaces: string[]) {
    const config = getConfig();
    for (const space of spaces) {
        const group = Object.values(config.groups).find(g => g.path == space);
        if (!group) continue;
        let view: FeedView | undefined;
        for (const format of ['json', 'xml'] as const) {
            const topic = postsFeedUrl(config, group, format);
            if (!(await subscriptions(topic)).length) continue;
            view ??= await postsFeedView(group);
            const body = renderFeed(format, view);
            const key = config.varDir + ' ' + topic, hash = createHash('sha256').update(body).digest('hex');
            if (lastSent.get(key) == hash) continue;
            lastSent.set(key, hash);
            await distribute(config, topic, body, CONTENT_TYPES[format]);
        }
    }
}

// Sends pending notifications at once and waits until all work after responses is done (tests, shutdown).
export async function websubIdle() {
    while (timer || running.size) {
        if (timer) flush();
        await Promise.all(running);
    }
}
