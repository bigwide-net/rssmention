// Usage counters for the dashboard: per group or feed (its space path), how often its feeds were read and how many
// comments were published, in minutes of the last 24 hours. They are kept in $RSSMENTION_VAR/stats.json, written
// once a minute while something changed, and when the process is stopped.
import path from 'path';
import { getConfig } from './config';
import { log as rootLog } from './log';
import { cleanLine } from './sanitize';
import { time } from './server-common';
import { readJson, writeJson } from './storage';

const MAX_USER_AGENT = 512;

// - posts: the posts feed of a group, its archives, or the proxied feed of a proxy
// - comments: comment feeds (replies to posts and comments)
// - published: new comments published (not edits, reactions or mentions)
export const METRICS = ['posts', 'comments', 'published'] as const;
export type Metric = typeof METRICS[number];

const MINUTE = 60_000;
const DAY_MINUTES = 24 * 60;
export const FLUSH_INTERVAL_MS = MINUTE;

const log = rootLog.sub('stats');

// `${space path} ${metric}` → minute since the epoch → count
let counters = new Map<string, Map<number, number>>();
let loadedFrom: string | undefined;
let dirty = false;

const storePath = () => path.join(getConfig().varDir, 'stats.json');
const minuteNow = () => Math.floor(time.now().getTime() / MINUTE);
const key = (space: string, metric: Metric) => `${space} ${metric}`;

// Counts one event of the space at the current minute.
export function count(space: string, metric: Metric): void {
    const k = key(space, metric), minute = minuteNow();
    const minutes = counters.get(k) ?? new Map<number, number>();
    minutes.set(minute, (minutes.get(minute) ?? 0) + 1);
    counters.set(k, minutes);
    dirty = true;
}

export interface Counts {
    hour: number;
    day: number;
}

// The events of the last 60 minutes and of the last 24 hours, the current minute included.
export function counts(space: string, metric: Metric): Counts {
    const now = minuteNow();
    let hour = 0, day = 0;
    for (const [minute, n] of counters.get(key(space, metric)) ?? []) {
        if (minute > now - 60) hour += n;
        if (minute > now - DAY_MINUTES) day += n;
    }
    return { hour, day };
}

// Drops minutes older than a day.
function prune(): void {
    const limit = minuteNow() - DAY_MINUTES;
    for (const [k, minutes] of counters) {
        for (const minute of minutes.keys())
            if (minute <= limit) minutes.delete(minute);
        if (!minutes.size) counters.delete(k);
    }
}

type StoredStats = Record<string, Record<string, number>>;

// Reads the counters of the config's varDir.
export async function loadStats(): Promise<void> {
    const file = storePath();
    const stored = await readJson<StoredStats>(file).catch(err => {
        log.error('Reading {0} failed: {1}', file, err?.message ?? String(err));
        return undefined;
    });
    counters = new Map(Object.entries(stored ?? {}).map(([k, minutes]) =>
        [k, new Map(Object.entries(minutes).map(([m, n]) => [Number(m), Number(n)]))]));
    loadedFrom = file;
    dirty = false;
    prune();
}

// Writes the counters if they changed since the last write.
export async function flushStats(): Promise<void> {
    if (!dirty || loadedFrom != storePath()) return;
    prune();
    dirty = false;
    const stored: StoredStats = {};
    for (const [k, minutes] of counters) stored[k] = Object.fromEntries(minutes);
    try {
        await writeJson(storePath(), stored);
    } catch (err: any) {
        dirty = true;
        log.error('Writing the stats failed: {0}', err?.message ?? String(err));
    }
}

// ---- recent fetchers of the posts feeds, in memory only ----


// space path → `${ip} ${user agent}` → the user agent and the last fetch. A Map keeps the order of insertion, so
// moving a fetcher to the end on every fetch makes the first entry the one that fetched longest ago.
let fetchers = new Map<string, Map<string, { ua: string, at: number }>>();

// Remembers a fetch of a posts feed, keeping the `max` fetchers (user agent and address) that fetched last.
export function recordFetch(space: string, userAgent: string | undefined, ip: string | undefined, max: number): void {
    if (max <= 0) return;
    const ua = cleanLine(userAgent ?? '', MAX_USER_AGENT), k = `${ip ?? ''} ${ua}`;
    const recent = fetchers.get(space) ?? new Map();
    recent.delete(k);
    recent.set(k, { ua, at: time.now().getTime() });
    while (recent.size > max) recent.delete(recent.keys().next().value!);
    fetchers.set(space, recent);
}

export interface UserAgentFetches {
    ua: string;
    // how many fetchers (addresses) with this user agent are remembered
    fetchers: number;
    // ms since the epoch
    last: number;
}

// The user agents of the remembered fetchers, without their addresses, the latest fetch first.
export function recentUserAgents(space: string): UserAgentFetches[] {
    const byUa = new Map<string, UserAgentFetches>();
    for (const { ua, at } of fetchers.get(space)?.values() ?? []) {
        const e = byUa.get(ua);
        if (e) Object.assign(e, { fetchers: e.fetchers + 1, last: Math.max(e.last, at) });
        else byUa.set(ua, { ua, fetchers: 1, last: at });
    }
    return [...byUa.values()].sort((a, b) => b.last - a.last);
}

export const fetcherCount = (space: string) => fetchers.get(space)?.size ?? 0;

// For tests: forgets all counters and fetchers.
export function clearStats(): void {
    fetchers = new Map();
    counters = new Map();
    loadedFrom = undefined;
    dirty = false;
}

export async function startStats(): Promise<NodeJS.Timeout> {
    await loadStats();
    // a restart (systemd sends SIGTERM) keeps the last minute too
    process.once('SIGTERM', () => void flushStats());
    return setInterval(flushStats, FLUSH_INTERVAL_MS).unref();
}
