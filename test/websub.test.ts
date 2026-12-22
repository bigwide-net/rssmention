process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import { readFileSync } from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../controller';
import { websubIdle } from '../handler/websub';
import { ConfigError, getConfig, parseConfig, TRUSTED_READERS } from '../lib/config';
import { HttpRequestOptions, HttpResponse } from '../lib/fetch';
import { appendToLog, StoredItem, writePostMeta } from '../lib/storage';
import { MAX_LEASE, MIN_LEASE, signature, subscriptions, websubDeps } from '../lib/websub';
import { BLOG_JSON, BLOG_XML, testConfig } from './helpers';

const G = 'https://rm.example/groups/twowaves';
const TOPIC = `${G}/posts.json`;
const HUB = 'https://rm.example/websub';

interface Call {
    url: URL;
    options: HttpRequestOptions;
}

describe('WebSub hub', () => {
    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let calls: Call[];
    // how a callback answers: verification GETs echo the challenge, notifications get 204, unless overridden
    let answer: (call: Call) => Partial<HttpResponse>;
    const originalDeps = { ...websubDeps };

    function setup(top: any = {}, feed: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig({}, feed, top));
        app = createApp({ happyServer: false });
    }

    beforeEach(() => {
        setup();
        calls = [];
        answer = ({ url, options }) => options.method == 'POST' ? { status: 204 } : { status: 200, body: url.searchParams.get('hub.challenge')! };
        websubDeps.request = async (url, options = {}) => {
            const call = { url, options };
            calls.push(call);
            return { status: 200, body: '', headers: {}, ...answer(call) };
        };
    });

    afterEach(async () => {
        await websubIdle();
        Object.assign(websubDeps, originalDeps);
        cleanup();
        cleanup = undefined as any;
    });

    const hub = (form: Record<string, string>) => request(app).post('/websub').set('User-Agent', 'Reader/1.0').type('form').send(form);
    const subscribe = (callback: string, extra: Record<string, string> = {}) =>
        hub({ 'hub.mode': 'subscribe', 'hub.topic': TOPIC, 'hub.callback': callback, ...extra });

    async function subscribed(callback: string, extra: Record<string, string> = {}) {
        const res = await subscribe(callback, extra);
        expect(res.status).toBe(202);
        await websubIdle();
    }

    const pings = () => calls.filter(c => c.options.method == 'POST');

    let n = 0;
    const post = (): StoredItem => ({
        id: `post${++n}`.padEnd(10, 'x'), title: `Post ${n}`, content_html: '<p>Hi</p>', date_published: new Date().toISOString(),
        _rssmention: { kind: 'post', source: 'https://alice.example/feed.xml#p', target: TOPIC, submittedAt: new Date().toISOString() },
    });

    async function publish() {
        const item = post();
        const archive = await appendToLog('groups/twowaves', 'published', item);
        await writePostMeta('groups/twowaves', { guid: item.id, archive, allowComments: true, counts: {}, total: 0 });
        await websubIdle();
    }

    describe('config', () => {
        const parse = (websub: any) => parseConfig(JSON.stringify({ baseUrl: 'https://rm.example', groups: { a: { name: 'A', topic: 't', adminToken: 'abcdefghijklmn' } }, websub }));

        it('is on by default, for 1000 subscribers and the common cloud feed readers', () => {
            expect(parse(undefined).websub).toEqual({ enabled: true, maxSubscribers: 1000, trustedDomains: TRUSTED_READERS });
            expect(TRUSTED_READERS).toEqual(expect.arrayContaining(['feedly.com', 'inoreader.com', 'feedbin.com', 'newsblur.com']));
        });

        it('can be turned off or changed', () => {
            expect(parse(false).websub.enabled).toBe(false);
            expect(parse({ maxSubscribers: 10, trustedDomains: ['*.Feedly.com', '.inoreader.com.'] }).websub)
                .toEqual({ enabled: true, maxSubscribers: 10, trustedDomains: ['feedly.com', 'inoreader.com'] });
        });

        it.each([
            ['on', /websub must be an object or false/],
            [{ max: 1 }, /websub: unknown key max/],
            [{ enabled: 'yes' }, /websub.enabled must be a boolean/],
            [{ maxSubscribers: -1 }, /websub.maxSubscribers must be a whole number/],
            [{ maxSubscribers: 1.5 }, /websub.maxSubscribers must be a whole number/],
            [{ trustedDomains: 'feedly.com' }, /websub.trustedDomains must be an array/],
            [{ trustedDomains: ['https://feedly.com/'] }, /websub.trustedDomains\[0\] must be a domain/],
            [{ trustedDomains: ['localhost'] }, /websub.trustedDomains\[0\] must be a domain/],
        ])('refuses websub: %j', (websub, message) => {
            expect(() => parse(websub)).toThrow(ConfigError);
            expect(() => parse(websub)).toThrow(message);
        });
    });

    describe('discovery', () => {
        it('names the hub in the posts feeds', async () => {
            const json = await request(app).get('/groups/twowaves/posts.json');
            expect(json.body.hubs).toEqual([{ type: 'WebSub', url: HUB }]);
            expect(json.headers.link).toContain(`<${HUB}>; rel="hub", <${TOPIC}>; rel="self"`);
            const rss = await request(app).get('/groups/twowaves/posts.xml');
            expect(rss.text).toContain(`<atom:link rel="hub" href="${HUB}"/>`);
            expect(rss.headers.link).toContain(`<${HUB}>; rel="hub", <${G}/posts.xml>; rel="self"`);
        });

        it('not in archives and comment feeds', async () => {
            const item = post();
            const archive = await appendToLog('groups/twowaves', 'published', item);
            await writePostMeta('groups/twowaves', { guid: item.id, archive, allowComments: true, counts: {}, total: 0 });
            for (const url of ['/groups/twowaves/archive/posts.000000.json', `/groups/twowaves/comments/${item.id}/comments.json`]) {
                const res = await request(app).get(url);
                expect(res.status).toBe(200);
                expect(res.body.hubs).toBeUndefined();
                expect(res.headers.link).not.toContain('rel="hub"');
            }
        });

        it('not while the hub is off', async () => {
            setup({ websub: false });
            const json = await request(app).get('/groups/twowaves/posts.json');
            expect(json.body.hubs).toBeUndefined();
            expect(json.headers.link).not.toContain('rel="hub"');
            expect((await request(app).get('/groups/twowaves/posts.xml')).text).not.toContain('rel="hub"');
            expect((await subscribe('https://reader.example/cb')).status).toBe(404);
            expect((await request(app).get('/websub')).status).toBe(404);
        });
    });

    describe('subscribing', () => {
        it('verifies the intent after answering 202, then stores the subscription', async () => {
            const res = await subscribe('https://reader.example/cb?feed=1', { 'hub.lease_seconds': '86400', 'hub.secret': 's3cret' });
            expect(res.status).toBe(202);
            await websubIdle();
            expect(calls).toHaveLength(1);
            const { url, options } = calls[0];
            expect(options.method ?? 'GET').toBe('GET');
            expect(url.origin + url.pathname).toBe('https://reader.example/cb');
            expect(Object.fromEntries(url.searchParams)).toEqual({
                feed: '1', 'hub.mode': 'subscribe', 'hub.topic': TOPIC, 'hub.challenge': expect.stringMatching(/^[0-9a-f]{48}$/), 'hub.lease_seconds': '86400',
            });
            expect(await subscriptions(TOPIC)).toEqual([{
                topic: TOPIC, callback: 'https://reader.example/cb?feed=1', host: 'reader.example', secret: 's3cret', expiresAt: expect.any(Number), createdAt: expect.any(Number),
                userAgent: 'Reader/1.0', renewedAt: expect.any(Number),
            }]);
            const file = JSON.parse(readFileSync(path.join(getConfig().varDir, 'websub.json'), 'utf8'));
            expect(file.subscriptions).toHaveLength(1);
        });

        it('takes the RSS feed as topic too', async () => {
            expect((await subscribe('https://reader.example/cb', { 'hub.topic': `${G}/posts.xml` })).status).toBe(202);
            await websubIdle();
            expect(await subscriptions(`${G}/posts.xml`)).toHaveLength(1);
        });

        it('keeps leases within bounds', async () => {
            const now = Date.now();
            websubDeps.now = () => now;
            await subscribed('https://a.example/cb', { 'hub.lease_seconds': '5' });
            await subscribed('https://b.example/cb', { 'hub.lease_seconds': '99999999' });
            await subscribed('https://c.example/cb');
            expect(calls.map(c => c.url.searchParams.get('hub.lease_seconds'))).toEqual([String(MIN_LEASE), String(MAX_LEASE), String(MAX_LEASE)]);
            expect((await subscriptions()).map(s => s.expiresAt)).toEqual([now + MIN_LEASE * 1000, now + MAX_LEASE * 1000, now + MAX_LEASE * 1000]);
        });

        it.each([
            ['a wrong challenge', () => ({ status: 200, body: 'nope' })],
            ['an error', () => ({ status: 404, body: '' })],
            ['a redirect', () => ({ status: 302, location: 'https://elsewhere.example/', body: '' })],
        ])('stores nothing if the callback answers with %s', async (_what, response) => {
            answer = response;
            await subscribed('https://reader.example/cb');
            expect(calls).toHaveLength(1);
            expect(await subscriptions()).toEqual([]);
        });

        it('renews a subscription', async () => {
            let now = 1_000_000;
            websubDeps.now = () => now;
            await subscribed('https://reader.example/cb', { 'hub.lease_seconds': '3600' });
            now += 1000;
            await subscribed('https://reader.example/cb', { 'hub.lease_seconds': '7200' });
            expect(await subscriptions()).toEqual([expect.objectContaining({ createdAt: 1_000_000, expiresAt: now + 7_200_000 })]);
        });

        it('unsubscribes after verification', async () => {
            await subscribed('https://reader.example/cb');
            const res = await hub({ 'hub.mode': 'unsubscribe', 'hub.topic': TOPIC, 'hub.callback': 'https://reader.example/cb' });
            expect(res.status).toBe(202);
            await websubIdle();
            expect(calls[1].url.searchParams.get('hub.mode')).toBe('unsubscribe');
            expect(calls[1].url.searchParams.has('hub.lease_seconds')).toBe(false);
            expect(await subscriptions()).toEqual([]);
        });

        it('forgets expired subscriptions', async () => {
            let now = 1_000_000;
            websubDeps.now = () => now;
            await subscribed('https://reader.example/cb', { 'hub.lease_seconds': '3600' });
            now += 3_600_000;
            expect(await subscriptions()).toEqual([]);
        });

        it.each([
            [{ 'hub.mode': 'publish' }, /hub.mode/],
            [{ 'hub.callback': 'ftp://reader.example/cb' }, /hub.callback/],
            [{ 'hub.callback': 'https://reader.example/cb#x' }, /hub.callback/],
            [{ 'hub.callback': 'https://user:pw@reader.example/cb' }, /hub.callback/],
            [{ 'hub.callback': 'https://rm.example/cb' }, /hub.callback/],
            [{ 'hub.callback': 'https://reader.example/' + 'x'.repeat(2048) }, /hub.callback/],
            [{ 'hub.topic': `${G}/archive/posts.000000.json` }, /hub.topic/],
            [{ 'hub.topic': `${G}/comments/abc/comments.json` }, /hub.topic/],
            [{ 'hub.topic': 'https://blog.example/feed.json' }, /hub.topic/],
            [{ 'hub.lease_seconds': 'forever' }, /hub.lease_seconds/],
            [{ 'hub.secret': 'x'.repeat(200) }, /hub.secret/],
        ])('refuses %j', async (form, message) => {
            const res = await hub({ 'hub.mode': 'subscribe', 'hub.topic': TOPIC, 'hub.callback': 'https://reader.example/cb', ...form });
            expect(res.status).toBe(400);
            expect(res.body).toMatchObject({ error: 'invalid_request', message: expect.stringMatching(message) });
            await websubIdle();
            expect(calls).toEqual([]);
        });

        it('takes only form-encoded requests', async () => {
            const res = await request(app).post('/websub').send({ 'hub.mode': 'subscribe', 'hub.topic': TOPIC, 'hub.callback': 'https://reader.example/cb' });
            expect(res.status).toBe(415);
            expect(res.body.error).toBe('unsupported_type');
        });

        it('answers GET with 405', async () => {
            const res = await request(app).get('/websub');
            expect(res.status).toBe(405);
            expect(res.headers.allow).toBe('POST');
        });
    });

    describe('limits', () => {
        it('takes at most maxSubscribers, but trusted cloud readers beyond, and renewals', async () => {
            setup({ websub: { maxSubscribers: 2 } });
            await subscribed('https://a.example/cb');
            await subscribed('https://b.example/cb');
            const res = await subscribe('https://c.example/cb');
            expect(res.status).toBe(403);
            expect(res.body.error).toBe('subscriber_limit');
            await subscribed('https://cloud.feedly.com/cb');
            await subscribed('https://inoreader.com/cb');
            await subscribed('https://a.example/cb');
            expect((await subscriptions()).map(s => s.host).sort()).toEqual(['a.example', 'b.example', 'cloud.feedly.com', 'inoreader.com']);
        });

        it('checks the limit again after verification', async () => {
            setup({ websub: { maxSubscribers: 1 } });
            // hold the verifications until both requests were accepted
            let release!: () => void;
            const gate = new Promise<void>(resolve => release = resolve);
            const request = websubDeps.request;
            websubDeps.request = async (url, options) => (await gate, request(url, options));
            expect((await subscribe('https://a.example/cb')).status).toBe(202);
            expect((await subscribe('https://b.example/cb')).status).toBe(202);
            release();
            await websubIdle();
            expect(await subscriptions()).toHaveLength(1);
        });

        it('takes at most 5 subscriptions per callback host and feed', async () => {
            for (let i = 0; i < 5; i++) await subscribed(`https://reader.example/cb${i}`);
            const res = await subscribe('https://reader.example/cb5');
            expect(res.status).toBe(403);
            expect(res.body.error).toBe('too_many_subscriptions');
            await subscribed('https://reader.example/cb5', { 'hub.topic': `${G}/posts.xml` });
            expect(await subscriptions()).toHaveLength(6);
        });
    });

    describe('distribution', () => {
        it('sends the changed feed to the subscribers, signed if they gave a secret', async () => {
            await subscribed('https://a.example/cb', { 'hub.secret': 'top secret' });
            await subscribed('https://b.example/cb');
            await subscribed('https://c.example/cb', { 'hub.topic': `${G}/posts.xml` });
            calls = [];
            await publish();
            const feed = await request(app).get('/groups/twowaves/posts.json');
            const rss = await request(app).get('/groups/twowaves/posts.xml');
            const sent = pings();
            expect(sent.map(c => c.url.href).sort()).toEqual(['https://a.example/cb', 'https://b.example/cb', 'https://c.example/cb']);
            const [a, b, c] = ['a', 'b', 'c'].map(h => sent.find(s => s.url.hostname == `${h}.example`)!.options);
            expect(a.body).toBe(feed.text);
            expect(a.headers).toEqual({
                'Content-Type': 'application/feed+json; charset=utf-8', Link: `<${HUB}>; rel="hub", <${TOPIC}>; rel="self"`, 'X-Hub-Signature': signature('top secret', feed.text),
            });
            expect(a.headers!['X-Hub-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
            expect(b.headers!['X-Hub-Signature']).toBeUndefined();
            expect(c.body).toBe(rss.text);
            expect(c.headers!['Content-Type']).toBe('application/rss+xml; charset=utf-8');
        });

        it('sends one notification for a burst of changes, and none if the feed is unchanged', async () => {
            await subscribed('https://a.example/cb');
            calls = [];
            await publish();
            expect(pings()).toHaveLength(1);
            await writePostMeta('groups/twowaves', { guid: 'unrelated', archive: 1, allowComments: true, counts: {}, total: 0 });
            await websubIdle();
            expect(pings()).toHaveLength(1);
            await publish();
            expect(pings()).toHaveLength(2);
        });

        it('removes subscribers that are gone', async () => {
            await subscribed('https://a.example/cb');
            await subscribed('https://b.example/cb');
            answer = ({ url, options }) => options.method != 'POST' ? { status: 200, body: url.searchParams.get('hub.challenge')! }
                : { status: url.hostname == 'a.example' ? 410 : 500 };
            await publish();
            expect(pings()).toHaveLength(2);
            expect((await subscriptions()).map(s => s.host)).toEqual(['b.example']);
        });

        it('sends nothing to expired subscriptions', async () => {
            let now = Date.now();
            websubDeps.now = () => now;
            await subscribed('https://a.example/cb', { 'hub.lease_seconds': '3600' });
            now += 3_600_000;
            await publish();
            expect(pings()).toEqual([]);
        });
    });

    describe('hubs of feeds published elsewhere', () => {
        const TOKEN = 'publish-token-123';
        const FEED_HUB = 'https://rm.example/comments/blog/websub';
        let feeds: Record<string, { status: number, body: string, contentType?: string }>;
        let fetched: string[];

        beforeEach(() => {
            setup({}, { websubToken: TOKEN });
            feeds = { [BLOG_JSON]: { status: 200, body: '{"version":"https://jsonfeed.org/version/1.1","items":[]}', contentType: 'application/feed+json' } };
            fetched = [];
            websubDeps.fetchFeed = async url => {
                fetched.push(url);
                return feeds[url] ?? { status: 404, body: '' };
            };
        });

        const feedSubscribe = (callback: string, topic = BLOG_JSON) =>
            request(app).post('/comments/blog/websub').type('form').send({ 'hub.mode': 'subscribe', 'hub.topic': topic, 'hub.callback': callback });
        const publish = (body: Record<string, string> = {}, token = TOKEN) =>
            request(app).post('/comments/blog/websub/publish').set('Authorization', `Bearer ${token}`).type('form').send(body);

        async function feedSubscribed(callback: string, topic = BLOG_JSON) {
            expect((await feedSubscribe(callback, topic)).status).toBe(202);
            await websubIdle();
        }

        it('takes subscriptions to the feed\'s URLs only', async () => {
            await feedSubscribed('https://reader.example/cb');
            await feedSubscribed('https://reader.example/cb', BLOG_XML);
            expect((await subscriptions()).map(s => s.topic)).toEqual([BLOG_JSON, BLOG_XML]);
            expect(calls[0].url.searchParams.get('hub.topic')).toBe(BLOG_JSON);
            expect((await feedSubscribe('https://reader.example/cb', TOPIC)).status).toBe(400);
            expect((await subscribe('https://reader.example/cb', { 'hub.topic': BLOG_JSON })).status).toBe(400);
            expect((await request(app).get('/comments/blog/websub')).status).toBe(405);
        });

        it('fetches the feed and sends it to its subscribers after the publisher\'s call', async () => {
            await feedSubscribed('https://a.example/cb');
            calls = [];
            const res = await publish();
            expect(res.status).toBe(202);
            expect(res.body.topics).toEqual([BLOG_XML, BLOG_JSON]);
            await websubIdle();
            expect(fetched).toEqual([BLOG_JSON]); // the RSS feed has no subscribers
            expect(pings()).toHaveLength(1);
            expect(pings()[0].url.href).toBe('https://a.example/cb');
            expect(pings()[0].options.body).toBe(feeds[BLOG_JSON].body);
            expect(pings()[0].options.headers).toEqual({ 'Content-Type': 'application/feed+json', Link: `<${FEED_HUB}>; rel="hub", <${BLOG_JSON}>; rel="self"` });
        });

        it('sends nothing if the feed is unchanged, or can\'t be fetched', async () => {
            await feedSubscribed('https://a.example/cb');
            calls = [];
            await publish();
            await websubIdle();
            await publish();
            await websubIdle();
            expect(pings()).toHaveLength(1);
            feeds[BLOG_JSON] = { status: 500, body: 'oops' };
            await publish();
            await websubIdle();
            expect(pings()).toHaveLength(1);
            feeds[BLOG_JSON] = { status: 200, body: '{"version":"https://jsonfeed.org/version/1.1","items":[{"id":"1"}]}' };
            await publish();
            await websubIdle();
            expect(pings()).toHaveLength(2);
            expect(pings()[1].options.headers!['Content-Type']).toBe('application/feed+json; charset=utf-8');
        });

        it('takes the changed feed as hub.url or url', async () => {
            await feedSubscribed('https://a.example/cb');
            await feedSubscribed('https://a.example/cb', BLOG_XML);
            feeds[BLOG_XML] = { status: 200, body: '<rss version="2.0"><channel/></rss>' };
            expect((await publish({ 'hub.mode': 'publish', 'hub.url': BLOG_XML })).body.topics).toEqual([BLOG_XML]);
            await websubIdle();
            expect(fetched).toEqual([BLOG_XML]);
            expect(pings()[0].options.headers!['Content-Type']).toBe('application/rss+xml; charset=utf-8');
            const json = await request(app).post('/comments/blog/websub/publish').set('Authorization', `Bearer ${TOKEN}`).send({ url: BLOG_JSON });
            expect(json.body.topics).toEqual([BLOG_JSON]);
            const unknown = await publish({ 'hub.url': 'https://blog.example/other.xml' });
            expect(unknown.status).toBe(400);
            expect(unknown.body.message).toMatch(/hub.url must be one of the feeds/);
        });

        it('needs the token', async () => {
            expect((await publish({}, 'wrong-token-1234')).status).toBe(401);
            expect((await request(app).post('/comments/blog/websub/publish')).status).toBe(401);
            await websubIdle();
            expect(fetched).toEqual([]);
        });

        it('is not there without a token, or while WebSub is off', async () => {
            setup();
            expect((await feedSubscribe('https://reader.example/cb')).status).toBe(404);
            expect((await publish()).status).toBe(404);
            setup({ websub: false }, { websubToken: TOKEN });
            expect((await feedSubscribe('https://reader.example/cb')).status).toBe(404);
            expect((await publish()).status).toBe(404);
        });

        it('refuses short tokens', () => {
            expect(() => setup({}, { websubToken: 'short' })).toThrow(/websubToken must have at least 12 characters/);
        });
    });
});
