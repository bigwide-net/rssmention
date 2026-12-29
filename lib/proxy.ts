/**
 * Proxied feeds (config `proxy`): rssmention fetches a feed from its source and serves it at
 * /proxy/<id>.(json|xml), in the source's format, with what the entry's `add` enables:
 *
 * - `websub`: the proxy's hub (/comments/<id>/websub) and the proxy URL as the feed's self link, replacing
 *   the source's hubs and self link (JSON Feed `hubs` and `feed_url`, RSS `<atom:link rel="hub|self">`);
 * - `comments`: each post's replies feed with its comment count (`_source.comments`, `<source:comments>`), and
 *   `allowComments: false` for the posts that the admin closed;
 * - `reactions`, `shares`: each post's RFC-16 reaction counts and RFC-17 share count.
 *
 * With any of `comments`, `reactions` and `shares`, the feed also gets the RFC-4 submissions element (where
 * comments, reactions and mentions go). If the feed takes mentions, it also gets the RFC-11 mention endpoint of its
 * items (`_mentions`, in RSS `<atom:link rel="https://bigwide.net/ns/mention">`), and in RSS a webmention link to
 * it, if the feed has no webmention link.
 *
 * A restricted proxy (lib/restricted.ts) has no hub: the source's hubs are removed, and the self link is the proxy URL.
 *
 * Everything else stays as the source has it. What the proxy adds replaces elements of the same kind in the
 * source. RSS is rewritten as a tree that keeps text and attributes as they are written (entities, CDATA,
 * comments), so only the additions change.
 */
import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import { Config, ProxyAdditions, ProxyFormat, RSSMENTION_NS, SpaceConfig } from './config';
import { decodeEntities } from './content';
import { HttpError } from './exceptions';
import { ATOM_NS, RM_NS_URIS, SOURCE_NS_URIS } from './feed-parse';
import { fetchFeed, FetchResult } from './fetch';
import { MENTION_REL } from './notify';
import { externalPostGuid } from './ids';
import { orderedCounts } from './reactions';
import { escapeXml, rssSubmissions, SOURCE_NS, submissionsJson } from './render';
import { isValidExternalGuid } from './sanitize';
import { readPostMeta, shareCount, SOURCE_ABOUT } from './storage';
import { commentsFeedUrl, mentionUrl, proxyFeedUrl } from './urls';
import { feedHub } from './websub';

// Whether the proxy adds the submissions element: it tells readers where comments, reactions and mentions go.
export const hasSubmissions = (add: ProxyAdditions) => add.comments || add.reactions || add.shares;

// Whether the proxy declares the mention endpoint of the feed's items (RFC-11 "In the feed").
const declaresMentions = (space: SpaceConfig) => space.acceptMentions && hasSubmissions(space.proxy!.add);

export const MENTIONS_ABOUT = 'https://github.com/bigwide-net/RFCs/blob/main/RFC-11-Mentions.md';

// The source can't be read, or is not a feed of its format.
export class ProxyError extends HttpError {
    constructor(message: string) {
        super('BadGateway', 502, message);
    }
}

export const proxyDeps = {
    // fresh from the publisher, past caches
    fetchFeed: (url: string): Promise<FetchResult> => fetchFeed(url, { 'Cache-Control': 'no-cache' }),
    now: () => Date.now(),
};

// How long a fetched source serves readers of the proxy. Notifications of the hub always fetch it anew.
export const PROXY_CACHE_MS = 60_000;

const cache = new Map<string, { at: number, body: string }>();
const inflight = new Map<string, Promise<string>>();

export function clearProxyCache() {
    cache.clear();
    sourceStatuses.clear();
    inflight.clear();
}

async function load(url: string): Promise<string> {
    let res: FetchResult;
    try {
        res = await proxyDeps.fetchFeed(url);
    } catch (err: any) {
        throw new ProxyError(`The feed ${url} could not be fetched: ${err?.message ?? err}`);
    }
    if (res.status != 200) throw new ProxyError(`The feed ${url} returned HTTP ${res.status}`);
    cache.set(url, { at: proxyDeps.now(), body: res.body });
    return res.body;
}

// The source feed, from the cache unless it is older than PROXY_CACHE_MS or `fresh`. Requests at the same time share one fetch.
function fetchSource(url: string, fresh: boolean): Promise<string> {
    const hit = cache.get(url);
    if (!fresh && hit && proxyDeps.now() - hit.at < PROXY_CACHE_MS) return Promise.resolve(hit.body);
    let running = inflight.get(url);
    if (!running) {
        running = load(url).finally(() => inflight.delete(url));
        inflight.set(url, running);
    }
    return running;
}

// The hub that the proxied feed names, if the proxy adds it and the hubs are on.
export const proxyHub = (config: Config, space: SpaceConfig) => config.websub.enabled ? feedHub(config, space)?.url : undefined;

export interface SourceStatus {
    // ms since the epoch: the last attempt, and the last that worked
    at: number;
    okAt?: number;
    // why the last attempt failed
    error?: string;
}

// The outcome of the last attempt to proxy each source URL, in memory (for the dashboard).
const sourceStatuses = new Map<string, SourceStatus>();

export const sourceStatus = (url: string) => sourceStatuses.get(url);

/** The proxied feed of the given format: the source with the additions. `fresh` fetches the source past the cache. */
export async function proxiedFeed(config: Config, space: SpaceConfig, format: ProxyFormat, fresh = false): Promise<string> {
    const url = space.proxy!.sources[format]!, at = proxyDeps.now();
    try {
        const body = await fetchSource(url, fresh);
        const feed = format == 'json' ? proxyJson(config, space, body) : proxyRss(config, space, body);
        sourceStatuses.set(url, { at, okAt: at });
        return feed;
    } catch (err: any) {
        sourceStatuses.set(url, { at, okAt: sourceStatuses.get(url)?.okAt, error: err?.message ?? String(err) });
        throw err;
    }
}

// ---- what the proxy adds to each post ----

interface PostAdditions {
    comments?: { feedUrl: string, count: number, total: number };
    // the admin closed the post
    closed: boolean;
    reactions?: Record<string, number>;
    shares?: number | string;
}

// The additions of the posts with the given guids (the posts' own guids), by guid. Guids that can't be the
// guid of a post of the feed (see isValidExternalGuid) get none.
async function postAdditions(config: Config, space: SpaceConfig, format: ProxyFormat, guids: (string | undefined)[]): Promise<Map<string, PostAdditions>> {
    const add = space.proxy!.add;
    const comments = add.comments && (space.acceptComments || space.acceptMentions);
    const reactions = add.reactions && !!space.reactions, shares = add.shares && space.acceptMentions;
    const result = new Map<string, PostAdditions>();
    if (!comments && !reactions && !shares) return result;
    const valid = [...new Set(guids.filter(isValidExternalGuid))];
    await Promise.all(valid.map(async guid => {
        const postGuid = externalPostGuid(space.id, guid);
        const meta = await readPostMeta(space.path, postGuid);
        result.set(guid, {
            ...(comments ? { comments: { feedUrl: commentsFeedUrl(config, space, postGuid, format, guid), count: meta?.counts[postGuid] ?? 0, total: meta?.total ?? 0 } } : {}),
            closed: add.comments && !!meta && !meta.allowComments,
            ...(reactions ? { reactions: orderedCounts(space.reactions, meta?.reactions?.[postGuid]) } : {}),
            ...(shares ? { shares: shareCount(meta) } : {}),
        });
    }));
    return result;
}

// ---- JSON Feed ----

const isObject = (v: unknown): v is Record<string, any> => typeof v == 'object' && v !== null && !Array.isArray(v);

// A post's guid as feed-parse reads it.
const jsonGuid = (id: unknown) => typeof id == 'number' ? String(id) : typeof id == 'string' ? id.trim() : undefined;

async function proxyJson(config: Config, space: SpaceConfig, body: string): Promise<string> {
    let feed: any;
    try {
        feed = JSON.parse(body.replace(/^﻿/, ''));
    } catch {
        throw new ProxyError(`The feed ${space.proxy!.sources.json} is not valid JSON`);
    }
    if (!isObject(feed) || typeof feed.version != 'string' || !feed.version.startsWith('https://jsonfeed.org/version/') || !Array.isArray(feed.items))
        throw new ProxyError(`The feed ${space.proxy!.sources.json} is not a JSON Feed`);
    const add = space.proxy!.add, hub = proxyHub(config, space);
    if (hub || space.proxy!.restricted) feed.feed_url = proxyFeedUrl(config, space, 'json');
    if (hub) feed.hubs = [{ type: 'WebSub', url: hub }];
    else if (space.proxy!.restricted) delete feed.hubs;
    if (hasSubmissions(add)) feed._submissions = submissionsJson(config, space);
    if (declaresMentions(space)) feed._mentions = { about: MENTIONS_ABOUT, url: mentionUrl(config, space) };
    const additions = await postAdditions(config, space, 'json', feed.items.map((item: any) => isObject(item) ? jsonGuid(item.id) : undefined));
    for (const item of feed.items) {
        const a = isObject(item) && additions.get(jsonGuid(item.id)!);
        if (!a) continue;
        if (a.comments) item._source = { about: SOURCE_ABOUT, ...(isObject(item._source) ? item._source : {}), comments: a.comments };
        if (a.closed) item._commenting = { ...(isObject(item._commenting) ? item._commenting : {}), about: RSSMENTION_NS, allowComments: false };
        if (a.reactions) item._reactions = a.reactions;
        if (a.shares) item._shares = { count: a.shares };
    }
    return JSON.stringify(feed);
}

// ---- RSS ----

// Text and attributes stay as written (processEntities: false), so the builder writes them back unchanged.
const XML_OPTIONS = {
    preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false, parseAttributeValue: false,
    trimValues: false, processEntities: false, htmlEntities: false, cdataPropName: '#cdata', commentPropName: '#comment',
} as const;

type XNode = Record<string, any>;

const tagOf = (n: XNode) => Object.keys(n).find(k => k != ':@')!;
const isElement = (n: XNode) => !/^[#?]/.test(tagOf(n));
const kids = (n: XNode): XNode[] => n[tagOf(n)];
const attr = (n: XNode, name: string): string | undefined => n[':@']?.['@_' + name];

// The text of an element, entities decoded.
const textOf = (n: XNode | undefined): string | undefined => n && kids(n).map(c => c['#text'] !== undefined ? decodeEntities(String(c['#text']))
    : c['#cdata'] ? kids(c).map(t => String(t['#text'] ?? '')).join('') : '').join('').trim() || undefined;

// Parses XML written by the proxy (escaped with escapeXml) into nodes to insert.
const fragment = (xml: string): XNode[] => kids(new XMLParser(XML_OPTIONS).parse(`<x>${xml}</x>`)[0]);

function xel(name: string, content: string | undefined, attrs: Record<string, string | number> = {}): string {
    const a = Object.entries(attrs).map(([k, v]) => ` ${k}="${escapeXml(String(v))}"`).join('');
    return content === undefined ? `<${name}${a}/>` : `<${name}${a}>${escapeXml(content)}</${name}>`;
}

const normalizeNs = (uri: string) => uri.trim().replace(/\/?$/, '/');

// The namespaces declared on <rss> and <channel>, which all the proxy's additions are inside.
class Namespaces {
    constructor(private rss: XNode, private channel: XNode) {}

    private declared(): [string, string][] {
        return Object.entries({ ...this.rss[':@'], ...this.channel[':@'] }).flatMap(([k, v]) => {
            const m = /^@_xmlns:(.+)$/.exec(k);
            return m && typeof v == 'string' ? [[m[1], normalizeNs(v)] as [string, string]] : [];
        });
    }

    // The prefixes of a namespace.
    prefixes(uris: string[]): string[] {
        const normalized = uris.map(normalizeNs);
        return this.declared().filter(([, uri]) => normalized.includes(uri)).map(([p]) => p);
    }

    // A prefix of the namespace: a declared one, else `preferred` (or preferred2, …), then declared on <rss>.
    prefix(uris: string[], preferred: string): string {
        const existing = this.prefixes(uris)[0];
        if (existing) return existing;
        const taken = new Set(this.declared().map(([p]) => p));
        let p = preferred;
        for (let n = 2; taken.has(p); n++) p = preferred + n;
        this.rss[':@'] = { ...this.rss[':@'], [`@_xmlns:${p}`]: uris[0] };
        return p;
    }
}

// Whether a node is the element `local` of one of the prefixes.
const isNamed = (n: XNode, prefixes: string[], local: string) => prefixes.some(p => tagOf(n) == `${p}:${local}`);

const isSpace = (n: XNode | undefined) => typeof n?.['#text'] == 'string' && /^\s*$/.test(n['#text']);

// Removes the matching child elements, each with the whitespace before it.
function removeChildren(parent: XNode, test: (n: XNode) => boolean) {
    const list = kids(parent);
    for (let i = list.length - 1; i >= 0; i--)
        if (isElement(list[i]) && test(list[i])) {
            const start = isSpace(list[i - 1]) ? i - 1 : i;
            list.splice(start, i - start + 1);
            i = start;
        }
}

// Inserts nodes into an element, before `before` (a child) or after its last element, each on a line of its own,
// indented as that child. Into an element without child elements, without line breaks.
function insert(parent: XNode, nodes: XNode[], before?: XNode) {
    if (!nodes.length) return;
    const list = kids(parent);
    const anchor = before ? list.indexOf(before) : list.map(isElement).lastIndexOf(true);
    if (anchor < 0) {
        list.push(...nodes);
        return;
    }
    const indent = isSpace(list[anchor - 1]) ? '\n' + list[anchor - 1]['#text'].split('\n').pop() : '\n';
    if (before) list.splice(anchor, 0, ...nodes.flatMap(n => [n, { '#text': indent }]));
    else list.splice(anchor + 1, 0, ...nodes.flatMap(n => [{ '#text': indent }, n]));
}

async function proxyRss(config: Config, space: SpaceConfig, body: string): Promise<string> {
    const url = space.proxy!.sources.xml;
    let doc: XNode[];
    try {
        doc = new XMLParser(XML_OPTIONS).parse(body.replace(/^﻿/, ''), true);
    } catch (err: any) {
        throw new ProxyError(`The feed ${url} is not valid XML: ${err?.message ?? err}`);
    }
    const rss = doc.find(n => tagOf(n) == 'rss');
    const channel = rss && kids(rss).find(n => tagOf(n) == 'channel');
    if (!channel) throw new ProxyError(`The feed ${url} is not an RSS 2.0 feed (missing rss/channel)`);
    // fetchFeed reads the body as UTF-8, and so it is written
    const declaration = doc.find(n => tagOf(n) == '?xml');
    if (declaration && attr(declaration, 'encoding') !== undefined) declaration[':@']['@_encoding'] = 'UTF-8';

    const ns = new Namespaces(rss!, channel);
    const add = space.proxy!.add, hub = proxyHub(config, space);
    const items = kids(channel).filter(n => tagOf(n) == 'item');
    const atoms = ns.prefixes([ATOM_NS]);
    const atomLink = (n: XNode, ...rels: string[]) => isNamed(n, atoms, 'link') && rels.includes((attr(n, 'rel') ?? '').trim().toLowerCase());
    const channelAdditions: string[] = [];
    if (hub || space.proxy!.restricted) {
        removeChildren(channel, n => atomLink(n, 'self', 'hub'));
        const atom = ns.prefix([ATOM_NS], 'atom');
        channelAdditions.push(xel(`${atom}:link`, undefined, { rel: 'self', href: proxyFeedUrl(config, space, 'xml'), type: 'application/rss+xml' }));
        if (hub) channelAdditions.push(xel(`${atom}:link`, undefined, { rel: 'hub', href: hub }));
    }
    if (hasSubmissions(add)) {
        removeChildren(channel, n => isNamed(n, ns.prefixes(RM_NS_URIS), 'submissions'));
        const rm = ns.prefix([RSSMENTION_NS], 'rm');
        channelAdditions.push(rssSubmissions(config, space).replace(/<(\/?)rm:/g, `<$1${rm}:`));
    }
    if (declaresMentions(space)) {
        removeChildren(channel, n => atomLink(n, MENTION_REL));
        const atom = ns.prefix([ATOM_NS], 'atom');
        channelAdditions.push(xel(`${atom}:link`, undefined, { rel: MENTION_REL, href: mentionUrl(config, space) }));
        if (!kids(channel).some(n => atomLink(n, 'webmention')))
            channelAdditions.push(xel(`${atom}:link`, undefined, { rel: 'webmention', href: mentionUrl(config, space) }));
    }
    insert(channel, channelAdditions.flatMap(fragment), items[0]);

    const guidOf = (item: XNode) => textOf(kids(item).find(n => tagOf(n) == 'guid')) ?? textOf(kids(item).find(n => tagOf(n) == 'link'));
    const additions = await postAdditions(config, space, 'xml', items.map(guidOf));
    for (const item of items) {
        const a = additions.get(guidOf(item)!);
        if (!a) continue;
        const nodes: string[] = [];
        const rms = () => ns.prefixes(RM_NS_URIS);
        if (a.comments) {
            removeChildren(item, n => isNamed(n, ns.prefixes(SOURCE_NS_URIS), 'comments'));
            nodes.push(xel(`${ns.prefix([SOURCE_NS], 'source')}:comments`, undefined, { count: a.comments.count, feedUrl: a.comments.feedUrl }));
        }
        if (a.closed) {
            const rm = ns.prefix([RSSMENTION_NS], 'rm');
            const closed = fragment(xel(`${rm}:allowComments`, 'false'));
            const commenting = kids(item).find(n => isElement(n) && isNamed(n, rms(), 'commenting'));
            if (commenting) {
                removeChildren(commenting, n => isNamed(n, rms(), 'allowComments'));
                insert(commenting, closed);
            } else
                nodes.push(`<${rm}:commenting>${xel(`${rm}:allowComments`, 'false')}</${rm}:commenting>`);
        }
        if (a.reactions) {
            removeChildren(item, n => isNamed(n, rms(), 'reaction'));
            const rm = ns.prefix([RSSMENTION_NS], 'rm');
            nodes.push(...Object.entries(a.reactions).map(([emoji, count]) => xel(`${rm}:reaction`, undefined, { emoji, count })));
        }
        if (a.shares) {
            removeChildren(item, n => isNamed(n, rms(), 'shares'));
            nodes.push(xel(`${ns.prefix([RSSMENTION_NS], 'rm')}:shares`, undefined, { count: a.shares }));
        }
        insert(item, nodes.flatMap(fragment));
    }
    return new XMLBuilder({ ...XML_OPTIONS, suppressEmptyNode: true }).build(doc);
}
