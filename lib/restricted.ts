/**
 * Restricted proxies (config `proxy.<id>.restricted`): only some domains may read the proxied feed and its comment
 * feeds, and comment there. A domain may if it is in `domains`, or if the checker, an HTTP endpoint of the
 * admin (`checkUrl`), says so: 2xx allows it, 4xx doesn't. The answers are cached for `cacheMinutes`. Any other
 * outcome is an error that lets nobody in and isn't cached.
 */
import { RestrictedConfig, SpaceConfig } from './config';
import { HttpError } from './exceptions';
import { httpRequest } from './fetch';
import { log as rootLog } from './log';

const CHECK_TIMEOUT_MS = 5000;
const MAX_CACHE_ENTRIES = 10_000;

const log = rootLog.sub('restricted');

export const restrictedDeps = {
    // The admin chose the URL: unlike those that strangers name, it may be on a private address.
    check: async (url: URL) => (await httpRequest(url, { timeoutMs: CHECK_TIMEOUT_MS, allowPrivate: true })).status,
    now: () => Date.now(),
};

// By the URL that was asked, which names the domain and holds the checker's secret: never log it.
const cache = new Map<string, { allowed: boolean, expires: number }>();
const inflight = new Map<string, Promise<boolean>>();

export function clearRestrictedCache() {
    cache.clear();
    inflight.clear();
}

// The checker gave no answer.
export class AccessCheckError extends HttpError {
    constructor() {
        super('AccessCheckFailed', 503, 'It could not be checked who has access to this feed. Please try again later.');
    }
}

function remember(url: string, allowed: boolean, cacheMinutes: number) {
    const now = restrictedDeps.now();
    if (cache.size >= MAX_CACHE_ENTRIES)
        for (const [key, { expires }] of cache)
            if (expires <= now) cache.delete(key);
    if (cache.size >= MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
    cache.set(url, { allowed, expires: now + cacheMinutes * 60_000 });
}

async function ask(space: SpaceConfig, host: string, url: string, cacheMinutes: number): Promise<boolean> {
    let status;
    try {
        status = await restrictedDeps.check(new URL(url));
    } catch (err: any) {
        // The message may quote the URL.
        log.error('The access check of {0} for {1} failed: {2}', host, space.path, String(err?.message ?? err).replaceAll(new URL(url).href, 'checkUrl'));
        throw new AccessCheckError();
    }
    const allowed = status >= 200 && status < 300;
    if (!allowed && (status < 400 || status >= 500)) {
        log.error('The access check of {0} for {1} returned HTTP {2}', host, space.path, status);
        throw new AccessCheckError();
    }
    remember(url, allowed, cacheMinutes);
    return allowed;
}

function askChecker(space: SpaceConfig, host: string, { checkUrl, cacheMinutes }: RestrictedConfig): Promise<boolean> {
    const values: Record<string, string> = { profile: host, feedName: space.name, proxyName: space.id };
    const url = checkUrl!.replace(/\{(\w+)\}/g, (_m, name) => encodeURIComponent(values[name]));
    const hit = cache.get(url);
    if (hit && hit.expires > restrictedDeps.now()) return Promise.resolve(hit.allowed);
    let running = inflight.get(url);
    if (!running) {
        running = ask(space, host, url, cacheMinutes).finally(() => inflight.delete(url));
        inflight.set(url, running);
    }
    return running;
}

/**
 * Whether the domain `host`, which must be proven, has access to the space: always, unless it is a restricted proxy.
 * Throws AccessCheckError if the checker gives no answer.
 */
export async function hasAccess(space: SpaceConfig, host: string): Promise<boolean> {
    const restricted = space.proxy?.restricted;
    return !restricted || restricted.domains.includes(host) || !!restricted.checkUrl && askChecker(space, host, restricted);
}
