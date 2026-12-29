process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import request from 'supertest';
import { createApp } from '../controller';
import { pollProxy, websubIdle } from '../handler/websub';
import { getConfig, parseConfig } from '../lib/config';
import { HttpRequestOptions } from '../lib/fetch';
import { externalPostGuid } from '../lib/ids';
import { processorDeps } from '../lib/processor';
import { clearProxyCache, PROXY_CACHE_MS, proxyDeps } from '../lib/proxy';
import { whenIdle } from '../lib/queue';
import { clearStatuses } from '../lib/status';
import { writePostMeta } from '../lib/storage';
import { callbackHost, websubDeps } from '../lib/websub';
import { ADMIN_TOKEN, BASE, jsonFeed, testConfig } from './helpers';

const SRC_XML = 'https://news.example/rss.xml';
const SRC_JSON = 'https://news.example/feed.json';
const N = `${BASE}/comments/news`;
const P = `${BASE}/proxy/news`;
const S = 'comments/news';
const HUB = `${N}/websub`;
const TOKEN = 'publish-token-123';
const BOB = 'https://bob.example/feed.json';
const POST = externalPostGuid('news', 'p-1');

const sourceJson = (extra: Record<string, any> = {}) => JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'News',
    feed_url: SRC_JSON,
    hubs: [{ type: 'WebSub', url: 'https://hub.cms.example/' }],
    ...extra,
    items: [
        { id: 'p-1', url: 'https://news.example/p-1', title: 'First', content_html: '<p>One</p>', _source: { about: 'x', markdown: 'One' } },
        { id: 'p-2', url: 'https://news.example/p-2', title: 'Second', content_html: '<p>Two</p>', _commenting: { notifyReplies: false } },
    ],
});

const sourceRss = (channelExtra = '', itemExtra = '') => `<?xml version="1.0" encoding="ISO-8859-1"?>
<!-- made by the CMS -->
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>News &amp; more</title>
    <link>https://news.example/</link>
    <atom:link href="${SRC_XML}" rel="self" type="application/rss+xml"/>
    <atom:link href="https://hub.cms.example/" rel="hub"/>
    ${channelExtra}
    <item>
      <title>First &lt;one&gt;</title>
      <guid isPermaLink="false">p-1</guid>
      <description><![CDATA[<p>One & only</p>]]></description>
      ${itemExtra}
    </item>
    <item>
      <link>https://news.example/p-2</link>
      <description>Two</description>
    </item>
  </channel>
</rss>`;

const proxyEntry = (overrides: any = {}) => ({
    name: 'News',
    socialSpec: 'news.example',
    adminToken: ADMIN_TOKEN,
    source: { rss: SRC_XML, json: SRC_JSON },
    ...overrides,
    submissionRules: { general: { minLength: 0 }, ...overrides.submissionRules },
});

describe('proxy', () => {
    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let sources: Record<string, { status: number, body: string }>;
    let fetches: string[];
    let now: number;
    let pings: { url: URL, options: HttpRequestOptions }[];
    const originals = { processor: { ...processorDeps }, proxy: { ...proxyDeps }, websub: { ...websubDeps } };

    function setup(entry: any = {}, top: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig({}, {}, { ...top, proxy: { news: proxyEntry(entry) } }));
        app = createApp({ happyServer: false });
        clearProxyCache();
    }

    beforeEach(() => {
        sources = { [SRC_JSON]: { status: 200, body: sourceJson() }, [SRC_XML]: { status: 200, body: sourceRss() } };
        fetches = [];
        now = Date.now();
        pings = [];
        const fetchFeed = async (source: string) => {
            const url = new URL(source);
            url.hash = '';
            fetches.push(url.href);
            return sources[url.href] ?? { status: 404, body: '' };
        };
        processorDeps.fetchFeed = fetchFeed;
        proxyDeps.fetchFeed = fetchFeed;
        proxyDeps.now = () => now;
        websubDeps.request = async (url, options = {}) => {
            if (options.method == 'POST') {
                pings.push({ url, options });
                return { status: 204, body: '', headers: {} };
            }
            return { status: 200, body: url.searchParams.get('hub.challenge')!, headers: {} };
        };
        setup();
    });

    afterEach(async () => {
        await whenIdle();
        await websubIdle();
        Object.assign(processorDeps, originals.processor);
        Object.assign(proxyDeps, originals.proxy);
        Object.assign(websubDeps, originals.websub);
        clearStatuses();
        clearProxyCache();
        cleanup();
        cleanup = undefined as any;
    });

    const get = (path: string) => request(app).get(path);

    describe('config', () => {
        const parse = (entry: any, extra: any = {}) =>
            parseConfig(JSON.stringify({ baseUrl: BASE, ...extra, proxy: { news: proxyEntry(entry) } }), {}).feedComments.news;

        it('is a feed space whose feeds are the proxy URLs, then the sources', () => {
            const space = parse({});
            expect(space).toMatchObject({ type: 'feed', path: S, feeds: [`${P}.xml`, `${P}.json`, SRC_XML, SRC_JSON] });
            expect(space.proxy).toEqual({
                sources: { xml: SRC_XML, json: SRC_JSON }, pollMinutes: 5,
                add: { websub: true, comments: true, reactions: true, shares: true },
            });
        });

        it('takes a single source URL, JSON Feed by its extension', () => {
            expect(parse({ source: SRC_JSON }).proxy!.sources).toEqual({ json: SRC_JSON });
            expect(parse({ source: 'https://news.example/feed' }).proxy!.sources).toEqual({ xml: 'https://news.example/feed' });
            expect(parse({ source: { rss: SRC_XML } }).feeds).toEqual([`${P}.xml`, SRC_XML]);
        });

        it('polls only without websubToken, and only with the hub', () => {
            expect(parse({ websubToken: TOKEN }).proxy!.pollMinutes).toBeUndefined();
            expect(parse({ pollMinutes: 15 }).proxy!.pollMinutes).toBe(15);
            expect(parse({ add: { websub: false } }).proxy!.pollMinutes).toBeUndefined();
        });

        it('rejects invalid entries', () => {
            expect(() => parse({ source: undefined })).toThrow('proxy.news.source must be a feed URL or {rss, json}');
            expect(() => parse({ source: { atom: SRC_XML } })).toThrow('unknown key atom');
            expect(() => parse({ source: 'ftp://news.example/x' })).toThrow('must be a http(s) URL');
            expect(() => parse({ add: { comment: true } })).toThrow('proxy.news.add: unknown key comment');
            expect(() => parse({ add: { submissions: true } })).toThrow('proxy.news.add: unknown key submissions');
            expect(() => parse({ add: { websub: 'yes' } })).toThrow('proxy.news.add.websub must be a boolean');
            expect(() => parse({ websubToken: TOKEN, pollMinutes: 5 })).toThrow('pollMinutes is only for proxies without websubToken');
            expect(() => parse({ add: { websub: false }, websubToken: TOKEN })).toThrow('need the hub');
            expect(() => parse({ pollMinutes: 0 })).toThrow('pollMinutes must be a whole number');
            expect(() => parse({ feeds: [SRC_XML] })).toThrow('proxy.news: unknown key feeds');
            expect(() => parse({}, { feedComments: { news: { name: 'x', adminToken: ADMIN_TOKEN, feeds: [SRC_XML] } } })).toThrow('feedComments has an entry news already');
        });

        it('takes a baseUrl of its own, e.g. a host of its own, for all its URLs', () => {
            const space = parse({ baseUrl: 'https://comments.news.example/' });
            expect(space.baseUrl).toBe('https://comments.news.example');
            expect(space.feeds).toEqual(['https://comments.news.example/proxy/news.xml', 'https://comments.news.example/proxy/news.json', SRC_XML, SRC_JSON]);
            expect(() => parse({ baseUrl: 'comments.news.example' })).toThrow('proxy.news.baseUrl must be an absolute http(s) URL');
            expect(() => parse({ baseUrl: 'https://comments.news.example/?x' })).toThrow('must not have a query or fragment');
        });

        it('is enough without groups and feedComments', () => {
            expect(Object.keys(parseConfig(JSON.stringify({ baseUrl: BASE, proxy: { news: proxyEntry() } }), {}).feedComments)).toEqual(['news']);
        });
    });

    describe('JSON Feed', () => {
        it('adds the hub, the submissions and the replies feeds, and keeps the rest', async () => {
            const res = await get('/proxy/news.json');
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toBe('application/feed+json; charset=utf-8');
            expect(res.headers.link).toBe(`<${HUB}>; rel="hub", <${P}.json>; rel="self"`);
            const feed = JSON.parse(res.text);
            expect(feed).toMatchObject({
                title: 'News',
                feed_url: `${P}.json`,
                hubs: [{ type: 'WebSub', url: HUB }],
                _submissions: { url: `${N}/comment`, policies: { comments: { requireSocialSpec: true } }, republish: 'full' },
            });
            expect(feed.items[0]).toEqual({
                id: 'p-1', url: 'https://news.example/p-1', title: 'First', content_html: '<p>One</p>',
                _source: { about: 'x', markdown: 'One', comments: { feedUrl: `${N}/post/p-1.json`, count: 0, total: 0 } },
            });
            expect(feed.items[1]._commenting).toEqual({ notifyReplies: false });
            expect(feed.items[1]._source.comments.feedUrl).toBe(`${N}/post/p-2.json`);
        });

        it('shows the counts, reactions and shares, and closed posts', async () => {
            setup({ submissionRules: { mentions: true, reactions: '👍❤️' } });
            await writePostMeta(S, { guid: POST, archive: 0, external: 'p-1', allowComments: false, counts: { [POST]: 2 }, total: 3, reactions: { [POST]: { '❤️': 4 } }, mentions: 7 });
            const feed = JSON.parse((await get('/proxy/news.json')).text);
            expect(feed.items[0]).toMatchObject({
                _source: { comments: { count: 2, total: 3 } },
                _commenting: { about: 'https://rssmention.bigwide.net/', allowComments: false },
                _reactions: { '❤️': 4 },
                _shares: { count: 7 },
            });
            expect(feed._submissions.policies.mentions).toEqual({ url: `${N}/mention`, republish: 'link' });
            expect(feed._mentions).toEqual({ about: 'https://github.com/bigwide-net/RFCs/blob/main/Interactions/Mentions.md', url: `${N}/mention` });
            expect(feed.items[1]._commenting).toEqual({ notifyReplies: false });
            expect(feed.items[1]._shares).toBeUndefined();
        });

        it('declares the mention endpoint only if the feed takes mentions, replacing the source\'s', async () => {
            sources[SRC_JSON].body = sourceJson({ _mentions: { url: 'https://old.example/mention' } });
            expect(JSON.parse((await get('/proxy/news.json')).text)._mentions).toEqual({ url: 'https://old.example/mention' });
            setup({ submissionRules: { mentions: true } });
            expect(JSON.parse((await get('/proxy/news.json')).text)._mentions.url).toBe(`${N}/mention`);
            setup({ submissionRules: { mentions: true }, add: { websub: false, comments: false, reactions: false, shares: false } });
            expect(JSON.parse((await get('/proxy/news.json')).text)._mentions).toEqual({ url: 'https://old.example/mention' });
        });

        it('adds only what `add` enables', async () => {
            setup({ add: { websub: false, comments: false, reactions: false, shares: false } });
            const res = await get('/proxy/news.json');
            expect(res.headers.link).toBeUndefined();
            expect(JSON.parse(res.text)).toEqual(JSON.parse(sourceJson()));
        });

        it('adds the submissions element with any of comments, reactions and shares', async () => {
            setup({ add: { websub: false, comments: false, shares: false } });
            const feed = JSON.parse((await get('/proxy/news.json')).text);
            expect(feed._submissions.url).toBe(`${N}/comment`);
            expect(feed.items[0]._source?.comments).toBeUndefined();
        });

        it('has no hub while the hubs are off', async () => {
            setup({}, { websub: false });
            const feed = JSON.parse((await get('/proxy/news.json')).text);
            expect(feed.feed_url).toBe(SRC_JSON);
            expect(feed.hubs).toEqual([{ type: 'WebSub', url: 'https://hub.cms.example/' }]);
        });
    });

    describe('RSS', () => {
        it('adds the namespaces, links and elements, and keeps the rest as written', async () => {
            const res = await get('/proxy/news.xml');
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toBe('application/rss+xml; charset=utf-8');
            const xml = res.text;
            expect(xml).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<!-- made by the CMS -->/);
            expect(xml).toContain('xmlns:rm="https://rssmention.bigwide.net/" xmlns:source="http://source.scripting.com/"');
            expect(xml).toContain('<title>News &amp; more</title>');
            expect(xml).toContain('<title>First &lt;one&gt;</title>');
            expect(xml).toContain('<description><![CDATA[<p>One & only</p>]]></description>');
            expect(xml).not.toContain('hub.cms.example');
            expect(xml).not.toContain(`href="${SRC_XML}"`);
            expect(xml).toContain(`<atom:link rel="self" href="${P}.xml" type="application/rss+xml"/>\n    <atom:link rel="hub" href="${HUB}"/>`);
            expect(xml).toContain(`<rm:url>${N}/comment</rm:url>`);
            expect(xml).toContain(`<description><![CDATA[<p>One & only</p>]]></description>\n      <source:comments count="0" feedUrl="${N}/post/p-1.xml"/>`);
            // the second post, by its link
            expect(xml).toContain(`<source:comments count="0" feedUrl="${N}/post/https:%2F%2Fnews.example%2Fp-2.xml"/>`);
            expect(xml).not.toContain('rel="webmention"');
        });

        it('uses the prefixes the feed declared, and replaces what the proxy adds', async () => {
            sources[SRC_XML].body = sourceRss('<r:submissions><r:url>https://old.example/</r:url></r:submissions>',
                '<s:comments count="9" feedUrl="https://old.example/c.xml"/><r:commenting><r:allowComments>true</r:allowComments></r:commenting>')
                .replace('<rss version="2.0"', '<rss version="2.0" xmlns:r="https://rssmention.bigwide.net/" xmlns:s="http://source.scripting.com/" xmlns:rm="urn:other"');
            setup({ submissionRules: { mentions: true } });
            await writePostMeta(S, { guid: POST, archive: 0, external: 'p-1', allowComments: false, counts: { [POST]: 1 }, total: 1 });
            const xml = (await get('/proxy/news.xml')).text;
            expect(xml).not.toContain('old.example');
            expect(xml).not.toContain('<rm:');
            expect(xml).toContain(`<r:url>${N}/comment</r:url>`);
            expect(xml).toContain(`<s:comments count="1" feedUrl="${N}/post/p-1.xml"/>`);
            expect(xml).toContain('<r:commenting><r:allowComments>false</r:allowComments></r:commenting>');
            expect(xml).toContain(`<atom:link rel="https://bigwide.net/ns/mention" href="${N}/mention"/>`);
            expect(xml).toContain(`<atom:link rel="webmention" href="${N}/mention"/>`);
        });

        it('replaces the mention link of the feed', async () => {
            sources[SRC_XML].body = sourceRss('<atom:link rel="https://bigwide.net/ns/mention" href="https://old.example/mention"/>');
            setup({ submissionRules: { mentions: true } });
            const xml = (await get('/proxy/news.xml')).text;
            expect(xml).not.toContain('old.example');
            expect(xml.match(/rel="https:\/\/bigwide.net\/ns\/mention"/g)).toHaveLength(1);
        });

        it('keeps a webmention link of the feed', async () => {
            sources[SRC_XML].body = sourceRss('<atom:link rel="webmention" href="https://webmention.example/news"/>');
            setup({ submissionRules: { mentions: true } });
            const xml = (await get('/proxy/news.xml')).text;
            expect(xml).toContain('href="https://webmention.example/news"');
            expect(xml).not.toContain(`rel="webmention" href="${N}/mention"`);
            expect(xml).toContain(`<atom:link rel="https://bigwide.net/ns/mention" href="${N}/mention"/>`);
        });
    });

    describe('sources', () => {
        it('serves the source from a cache for a minute', async () => {
            await get('/proxy/news.json');
            await get('/proxy/news.json');
            expect(fetches).toEqual([SRC_JSON]);
            now += PROXY_CACHE_MS;
            await get('/proxy/news.json');
            expect(fetches).toEqual([SRC_JSON, SRC_JSON]);
        });

        it('answers 502 if the source fails or is not a feed of its format', async () => {
            sources[SRC_JSON] = { status: 500, body: '' };
            const res = await get('/proxy/news.json');
            expect(res.status).toBe(502);
            expect(res.body.message).toBe(`The feed ${SRC_JSON} returned HTTP 500`);
            sources[SRC_XML] = { status: 200, body: sourceJson() };
            expect((await get('/proxy/news.xml')).status).toBe(502);
        });

        it('serves only the configured formats of proxies', async () => {
            setup({ source: SRC_JSON });
            expect((await get('/proxy/news.xml')).status).toBe(404);
            expect((await get('/proxy/blog.json')).status).toBe(404);
        });
    });

    describe('comments', () => {
        async function comment(target: string) {
            sources[BOB] = { status: 200, body: jsonFeed([{ guid: 'c1', markdown: 'Nice', inReplyTo: target, account: '@bob.example', author: 'Bob' }]) };
            const res = await request(app).post('/comments/news/comment').type('form').send({ source: `${BOB}#c1`, target });
            expect([res.status, res.body.message]).toEqual([201, undefined]);
            await whenIdle();
            return (await get(`/comments/news/status/${res.body.guid}`)).body;
        }

        it('takes replies to the proxied feed, checked at the source', async () => {
            expect(await comment(`${P}.xml#p-1`)).toMatchObject({ status: 'success' });
            expect(fetches).not.toContain(`${P}.xml`);
            expect(fetches).toContain(SRC_XML);
            const feed = JSON.parse((await get('/proxy/news.json')).text);
            expect(feed.items[0]._source.comments).toEqual({ feedUrl: `${N}/post/p-1.json`, count: 1, total: 1 });
            const replies = (await get('/comments/news/post/p-1.json')).body;
            expect(replies.items[0]._source.inReplyTo).toMatchObject({ value: `${P}.json#p-1`, feedUrl: `${P}.json` });
        });

        it('takes replies to the source feed', async () => {
            expect(await comment(`${SRC_JSON}#p-1`)).toMatchObject({ status: 'success' });
        });
    });

    describe('on a host of its own', () => {
        const OWN = 'https://comments.news.example';
        beforeEach(() => setup({ baseUrl: OWN }));

        it('gives its own URLs in the feed', async () => {
            const res = await get('/proxy/news.json').set('Host', 'comments.news.example');
            expect(res.headers.link).toBe(`<${OWN}/comments/news/websub>; rel="hub", <${OWN}/proxy/news.json>; rel="self"`);
            const feed = JSON.parse(res.text);
            expect(feed).toMatchObject({ feed_url: `${OWN}/proxy/news.json`, _submissions: { url: `${OWN}/comments/news/comment` } });
            expect(feed.items[0]._source.comments.feedUrl).toBe(`${OWN}/comments/news/post/p-1.json`);
        });

        it('takes replies to its own proxy URLs, and none from its own host', async () => {
            sources[BOB] = { status: 200, body: jsonFeed([{ guid: 'c1', markdown: 'Nice', inReplyTo: `${OWN}/proxy/news.json#p-1`, account: '@bob.example', author: 'Bob' }]) };
            const ok = await request(app).post('/comments/news/comment').type('form').send({ source: `${BOB}#c1`, target: `${OWN}/proxy/news.json#p-1` });
            expect([ok.status, ok.body.message]).toEqual([201, undefined]);
            await whenIdle();
            expect((await get(`/comments/news/status/${ok.body.guid}`)).body).toMatchObject({ status: 'success' });
            const own = await request(app).post('/comments/news/comment').type('form').send({ source: `${OWN}/x.json#c1`, target: `${OWN}/proxy/news.json#p-1` });
            expect([own.status, own.body.message]).toEqual([400, 'source must not be on this server']);
        });

        it('is one of the hosts that the hub never calls', () => {
            expect(callbackHost(getConfig(), `${OWN}/cb`)).toBeUndefined();
            expect(callbackHost(getConfig(), 'https://reader.example/cb')).toBe('reader.example');
        });
    });

    describe('WebSub', () => {
        async function subscribe(topic = `${P}.json`) {
            const res = await request(app).post('/comments/news/websub').type('form')
                .send({ 'hub.mode': 'subscribe', 'hub.topic': topic, 'hub.callback': 'https://reader.example/cb' });
            expect(res.status).toBe(202);
            await websubIdle();
        }

        const publish = (body: Record<string, string> = {}, token = TOKEN) =>
            request(app).post('/comments/news/websub/publish').set('Authorization', `Bearer ${token}`).type('form').send(body);

        it('takes subscriptions to the proxy URLs only', async () => {
            await subscribe();
            const res = await request(app).post('/comments/news/websub').type('form')
                .send({ 'hub.mode': 'subscribe', 'hub.topic': SRC_JSON, 'hub.callback': 'https://reader.example/cb' });
            expect(res.status).toBe(400);
        });

        it('sends the proxied feed after the publisher\'s call', async () => {
            setup({ websubToken: TOKEN });
            await subscribe();
            await get('/proxy/news.json');
            fetches = [];
            const res = await publish();
            expect(res.status).toBe(202);
            expect(res.body.topics).toEqual([`${P}.xml`, `${P}.json`]);
            await websubIdle();
            // fetched anew, past the cache; the RSS feed has no subscribers
            expect(fetches).toEqual([SRC_JSON]);
            expect(pings).toHaveLength(1);
            expect(JSON.parse(pings[0].options.body!)).toMatchObject({ feed_url: `${P}.json`, hubs: [{ url: HUB }] });
            expect(pings[0].options.headers!.Link).toBe(`<${HUB}>; rel="hub", <${P}.json>; rel="self"`);
            // unchanged: nothing sent
            await publish();
            await websubIdle();
            expect(pings).toHaveLength(1);
            sources[SRC_JSON].body = sourceJson({ title: 'News!' });
            expect((await publish({ 'hub.url': SRC_JSON })).body.topics).toEqual([`${P}.json`]);
            await websubIdle();
            expect(pings).toHaveLength(2);
            expect((await publish({}, 'wrong-token-1234')).status).toBe(401);
        });

        it('polls the source without websubToken', async () => {
            await subscribe();
            expect((await publish()).status).toBe(404);
            pollProxy('news');
            await websubIdle();
            expect(pings).toHaveLength(1);
            pollProxy('news');
            await websubIdle();
            expect(pings).toHaveLength(1);
            sources[SRC_JSON].body = sourceJson({ title: 'News!' });
            pollProxy('news');
            await websubIdle();
            expect(pings).toHaveLength(2);
            expect(JSON.parse(pings[1].options.body!).title).toBe('News!');
        });

        it('fetches nothing for topics without subscribers', async () => {
            pollProxy('news');
            await websubIdle();
            expect(fetches).toEqual([]);
        });

        it('sends the feed when its comment counts change', async () => {
            await subscribe();
            pollProxy('news');
            await websubIdle();
            expect(pings).toHaveLength(1);
            await writePostMeta(S, { guid: POST, archive: 0, external: 'p-1', allowComments: true, counts: { [POST]: 1 }, total: 1 });
            await websubIdle();
            expect(pings).toHaveLength(2);
            expect(JSON.parse(pings[1].options.body!).items[0]._source.comments.count).toBe(1);
        });

        it('has no hub with add.websub false', async () => {
            setup({ add: { websub: false } });
            expect((await request(app).post('/comments/news/websub').type('form').send({})).status).toBe(404);
        });
    });
});
