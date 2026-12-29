process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import { generateKeyPairSync, randomUUID, sign } from 'crypto';
import { createServer } from 'http';
import { AddressInfo } from 'net';
import request from 'supertest';
import { createApp } from '../controller';
import { pollProxy, websubIdle } from '../handler/websub';
import { ConfigError, getConfig, parseConfig } from '../lib/config';
import { renderValue } from '../lib/dashboard-pages';
import { clearIdentityCaches, IDENTITY_KEYS_REL, identityDeps, ISSUER_PROP } from '../lib/identity';
import { notifyDeps, whenNotified } from '../lib/notify';
import { processorDeps } from '../lib/processor';
import { clearProxyCache, proxyDeps } from '../lib/proxy';
import { whenIdle } from '../lib/queue';
import { clearRestrictedCache, hasAccess, restrictedDeps } from '../lib/restricted';
import { clearStatuses } from '../lib/status';
import { readQueue } from '../lib/storage';
import { feedHub } from '../lib/websub';
import { ADMIN_TOKEN, BASE, FeedItemSpec, jsonFeed, testConfig } from './helpers';

const SRC_JSON = 'https://cms.example/secret/feed.json';
const SRC_XML = 'https://cms.example/secret/rss.xml';
const POST = `${BASE}/proxy/news.json#p-1`;
const CHECK_URL = 'http://checker.example.com/isAllowed?domain={profile}&feed={feedName}&proxy={proxyName}&secret=supersecretcode';
const checkUrlOf = (host: string) => `http://checker.example.com/isAllowed?domain=${host}&feed=News%20%26%20more&proxy=news&secret=supersecretcode`;

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });

function token(host: string, { aud = BASE, scope = 'read', key = keys.privateKey } = {}): string {
    const now = Math.floor(Date.now() / 1000);
    const part = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = part({ typ: 'at+jwt', alg: 'RS256', kid: 'k1' }) + '.' + part({
        iss: `https://${host}`, sub: `https://${host}/`, aud, client_id: 'https://reader.example/', iat: now, exp: now + 60, jti: randomUUID(), scope,
    });
    return `${data}.${sign('RSA-SHA256', Buffer.from(data), key).toString('base64url')}`;
}

const entry = (overrides: any = {}) => ({
    name: 'News & more', adminToken: ADMIN_TOKEN, source: { rss: SRC_XML, json: SRC_JSON },
    restricted: { domains: ['alice.example'], checkUrl: CHECK_URL },
    ...overrides,
    submissionRules: { general: { minLength: 0 }, ...overrides.submissionRules },
});

describe('restricted proxies', () => {
    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let sources: Record<string, { status: number, body: string }>;
    let checks: string[];
    let check: () => number | Promise<number>;
    let now: number;
    const realCheck = restrictedDeps.check;
    const originals = [processorDeps, proxyDeps, identityDeps, restrictedDeps, notifyDeps].map(deps => [deps, { ...deps }] as const);

    function setup(overrides: any = {}, top: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig({}, {}, { ...top, proxy: { news: entry(overrides) } }));
        app = createApp({ happyServer: false });
    }

    beforeEach(() => {
        sources = {
            [SRC_JSON]: {
                status: 200,
                body: JSON.stringify({
                    version: 'https://jsonfeed.org/version/1.1', title: 'News', feed_url: SRC_JSON, hubs: [{ type: 'WebSub', url: 'https://hub.cms.example/' }],
                    items: [{ id: 'p-1', url: 'https://news.example/p-1', content_html: 'One' }],
                }),
            },
            [SRC_XML]: {
                status: 200,
                body: `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>News</title><atom:link rel="self" href="${SRC_XML}"/>`
                    + '<atom:link rel="hub" href="https://hub.cms.example/"/><item><guid>p-1</guid></item></channel></rss>',
            },
        };
        checks = [];
        check = () => 403;
        now = Date.now();
        proxyDeps.fetchFeed = processorDeps.fetchFeed = async (source: string) => sources[source.replace(/#.*/, '')] ?? { status: 404, body: '' };
        restrictedDeps.check = async url => {
            checks.push(url.href);
            return check();
        };
        restrictedDeps.now = () => now;
        identityDeps.fetchJson = async (url: string) => {
            const { hostname, pathname } = new URL(url);
            return {
                json: pathname == '/jwks.json' ? { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1' }] }
                    : { links: [{ rel: IDENTITY_KEYS_REL, href: `https://${hostname}/jwks.json`, properties: { [ISSUER_PROP]: `https://${hostname}` } }] },
            };
        };
        setup();
    });

    afterEach(async () => {
        await whenIdle();
        await websubIdle();
        for (const [deps, original] of originals) Object.assign(deps, original);
        clearIdentityCaches();
        clearProxyCache();
        clearRestrictedCache();
        clearStatuses();
        cleanup();
        cleanup = undefined as any;
    });

    const get = (path: string, host?: string) => {
        const req = request(app).get(path);
        return host ? req.set('Authorization', `Bearer ${token(host)}`) : req;
    };

    async function submit(host: string, item: Partial<FeedItemSpec> = {}, endpoint = 'comment') {
        const source = `https://${host}/feed.json`;
        sources[source] = { status: 200, body: jsonFeed([{ guid: 'c1', markdown: 'Nice', inReplyTo: POST, account: '@' + host, author: 'X', ...item }]) };
        const res = await request(app).post(`/comments/news/${endpoint}`).type('form').send({ source: `${source}#c1`, target: POST });
        expect([res.status, res.body.message]).toEqual([201, undefined]);
        await whenIdle();
        return { guid: res.body.guid, status: (await get(`/comments/news/status/${res.body.guid}`)).body };
    }

    describe('config', () => {
        const parse = (restricted: any, overrides: any = {}, proxyDefault?: any) =>
            parseConfig(JSON.stringify({ baseUrl: BASE, proxy: { ...(proxyDefault ? { default: proxyDefault } : {}), news: entry({ restricted, ...overrides }) } }), {}).feedComments.news;

        it('takes domains, checkUrl or both, without a hub, and requires the socialspec account', () => {
            const space = parse({ domains: ['@Alice.example', 'https://bücher.example/'] }, { submissionRules: { general: { requireSocialSpec: false } } });
            expect(space.proxy).toMatchObject({ add: { websub: false, comments: true }, restricted: { domains: ['alice.example', 'xn--bcher-kva.example'], cacheMinutes: 1 } });
            expect(space.proxy!.pollMinutes).toBeUndefined();
            expect(space.comments.requireSocialSpec).toBe(true);
            expect(parse({ checkUrl: CHECK_URL, cacheMinutes: 10 }).proxy!.restricted).toEqual({ domains: [], checkUrl: CHECK_URL, cacheMinutes: 10 });
            expect(parse(undefined).proxy).not.toHaveProperty('restricted');
        });

        it('can override a template with false', () => {
            expect(parse(undefined, {}, { restricted: { domains: ['a.example'] } }).proxy!.restricted!.domains).toEqual(['a.example']);
            expect(parse(false, {}, { restricted: { domains: ['a.example'] } }).proxy).not.toHaveProperty('restricted');
        });

        it.each([
            [{}, 'needs domains, checkUrl or both'],
            [true, 'must be an object'],
            [null, 'must be an object'],
            [{ domain: ['a.example'] }, 'unknown key domain'],
            [{ domains: 'a.example' }, 'domains must be an array'],
            [{ domains: ['localhost'] }, 'domains[0] must be a domain'],
            [{ checkUrl: 'http://c.example/?d={domain}' }, 'unknown placeholder {domain}'],
            [{ checkUrl: 'http://c.example/?f={feedName}' }, 'must contain {profile}'],
            [{ checkUrl: 'ftp://c.example/{profile}' }, 'must be an absolute http(s) URL'],
            [{ checkUrl: CHECK_URL, cacheMinutes: 0 }, 'cacheMinutes must be'],
            [{ checkUrl: CHECK_URL, cacheMinutes: 1.5 }, 'cacheMinutes must be'],
            [{ domains: [], cacheMinutes: 5 }, 'only for checkUrl'],
        ])('rejects %j', (restricted, message) => {
            expect(() => parse(restricted)).toThrow(ConfigError);
            expect(() => parse(restricted)).toThrow(message);
        });

        it('has no hub, and is not for feedComments', () => {
            expect(() => parse({ domains: [] }, { add: { websub: true } })).toThrow('can\'t have a hub');
            expect(() => parse({ domains: [] }, { websubToken: 'publish-token-123' })).toThrow('need the hub');
            expect(() => testConfig({}, { restricted: { domains: [] } })).toThrow('unknown key restricted');
        });

        it('hides checkUrl on the dashboard', () =>
            expect(renderValue(getConfig().feedComments.news)).not.toContain('supersecretcode'));
    });

    describe('reading', () => {
        const FEEDS = ['/proxy/news.json', '/proxy/news.xml', '/comments/news/post/p-1.json', '/comments/news/post/p-1.xml?show=mentions'];

        it.each([...FEEDS, '/comments/news/post/unknown.json', '/comments/news/comment/unknown.json'])('needs a valid token of a domain with access: %s', async path => {
            const none = await get(path);
            expect(none.status).toBe(401);
            expect(none.headers).toMatchObject({
                'www-authenticate': 'Bearer realm="News & more", identity="required"', 'cache-control': 'private, no-store', vary: expect.stringContaining('Authorization'),
            });
            const invalid = await get(path).set('Authorization', `Bearer ${token('alice.example', { key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey })}`);
            expect([invalid.status, invalid.headers['www-authenticate']]).toEqual([401, 'Bearer error="invalid_token"']);
            expect((await get(path).set('Authorization', `Bearer ${token('alice.example', { aud: 'https://other.example' })}`)).status).toBe(401);
            expect((await get(path).set('Authorization', `Bearer ${ADMIN_TOKEN}`)).status).toBe(401);
            expect(checks).toEqual([]);
            const denied = await get(path, 'carol.example');
            expect([denied.status, denied.headers['cache-control']]).toEqual([403, 'private, no-store']);
            expect((await request(app).head(path)).status).toBe(401);
        });

        it.each(FEEDS)('serves the feed to a listed domain, without asking the checker: %s', async path => {
            const res = await get(path, 'alice.example');
            expect(res.status).toBe(200);
            expect(res.headers).toMatchObject({ 'cache-control': 'private, no-store', vary: expect.stringContaining('Authorization') });
            expect(checks).toEqual([]);
            expect((await get(path, 'www.alice.example')).status).toBe(403);
        });

        it('names neither the source nor a hub', async () => {
            for (const format of ['json', 'xml']) {
                const { text, headers } = await get(`/proxy/news.${format}`, 'alice.example');
                expect(text).toContain(`${BASE}/proxy/news.${format}`);
                expect(text).not.toContain('cms.example');
                expect(headers.link ?? '').not.toContain('hub');
            }
            sources = {};
            clearProxyCache();
            const failed = await get('/proxy/news.json', 'alice.example');
            expect(failed.status).toBe(502);
            expect(failed.text).not.toContain('cms.example');
            const comment = await request(app).post('/comments/news/comment').type('form').send({ source: 'https://x.example/feed.json#c1', target: POST });
            expect(comment.status).toBe(400);
            expect(comment.text).not.toContain('cms.example');
        });

        it('has no WebSub hub', async () => {
            expect(feedHub(getConfig(), getConfig().feedComments.news)).toBeUndefined();
            expect((await request(app).post('/comments/news/websub').type('form').send({})).status).toBe(404);
            expect(() => pollProxy('news')).not.toThrow();
        });

        it('leaves other proxies public', async () => {
            setup({ restricted: undefined });
            const res = await get('/proxy/news.json');
            expect([res.status, res.headers['cache-control']]).toEqual([200, undefined]);
            expect((await get('/comments/news/post/p-1.json')).status).toBe(200);
        });
    });

    describe('checker', () => {
        const status = async (host = 'bob.example') => (await get('/proxy/news.json', host)).status;

        it('is asked with the encoded values, and its answers are cached for cacheMinutes', async () => {
            check = () => 204;
            expect(await status()).toBe(200);
            expect(checks).toEqual([checkUrlOf('bob.example')]);
            check = () => 404;
            expect(await status('carol.example')).toBe(403);
            now += 59_999;
            expect([await status(), await status('carol.example')]).toEqual([200, 403]);
            expect(checks).toHaveLength(2);
            now += 1;
            expect(await status()).toBe(403);
            expect(checks).toHaveLength(3);
            setup({ restricted: { checkUrl: CHECK_URL, cacheMinutes: 10 } });
            clearRestrictedCache();
            await status();
            now += 9 * 60_000;
            await status();
            expect(checks).toHaveLength(4);
        });

        it.each([500, 302, 0])('lets nobody in after HTTP %d, and asks again', async code => {
            check = () => code;
            const res = await get('/proxy/news.json', 'bob.example');
            expect([res.status, res.headers['cache-control']]).toEqual([503, 'private, no-store']);
            check = () => 200;
            expect(await status()).toBe(200);
        });

        it('lets nobody in if it can\'t be reached, without telling its URL', async () => {
            check = () => { throw new Error(`Timeout fetching ${checkUrlOf('bob.example')}`); };
            const res = await get('/proxy/news.json', 'bob.example');
            expect(res.status).toBe(503);
            expect(res.text).not.toMatch(/checker|secret/);
            expect(await status('alice.example')).toBe(200);
        });

        it('is asked once by requests at the same time', async () => {
            check = async () => 200;
            const space = getConfig().feedComments.news;
            expect(await Promise.all([1, 2, 3].map(() => hasAccess(space, 'bob.example')))).toEqual([true, true, true]);
            expect(checks).toHaveLength(1);
        });

        it('may be on a private address', async () => {
            const urls: string[] = [];
            const server = createServer((req, res) => {
                urls.push(req.url!);
                res.writeHead(req.url!.includes('bob.example') ? 200 : 403).end();
            });
            await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
            try {
                restrictedDeps.check = realCheck;
                setup({ restricted: { checkUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/{proxyName}?d={profile}` } });
                expect([await status(), await status('carol.example')]).toEqual([200, 403]);
                expect(urls).toEqual(['/news?d=bob.example', '/news?d=carol.example']);
            } finally {
                server.close();
            }
        });
    });

    describe('commenting', () => {
        it('takes comments from domains with access only', async () => {
            expect((await submit('alice.example')).status).toMatchObject({ status: 'success' });
            check = () => 200;
            const { guid, status } = await submit('bob.example');
            expect(status).toMatchObject({ status: 'success' });
            check = () => 403;
            expect((await submit('carol.example')).status).toMatchObject({ status: 'failure', code: 'restricted' });
            expect((await get('/comments/news/post/p-1.json', 'alice.example')).body.items).toHaveLength(2);
            expect((await get(`/comments/news/comment/${guid}.json`)).status).toBe(401);
            expect((await get(`/comments/news/comment/${guid}.json`, 'alice.example')).status).toBe(200);
        });

        it('takes reactions and mentions from domains with access only', async () => {
            setup({ submissionRules: { reactions: '👍', mentions: true } });
            expect((await submit('alice.example', { markdown: '👍' })).status).toMatchObject({ status: 'success', reaction: '👍' });
            expect((await submit('carol.example', { markdown: '👍' })).status).toMatchObject({ code: 'restricted' });
            const mention = (host: string) => submit(host, { link: `https://${host}/1`, title: 'About it' }, 'mention');
            expect((await mention('carol2.example')).status).toMatchObject({ code: 'restricted' });
            check = () => 200;
            expect((await mention('bob.example')).status).toMatchObject({ status: 'success', kind: 'mention' });
        });

        it('doesn\'t tell who has access for submissions that aren\'t valid', async () => {
            for (const host of ['alice.example', 'carol.example'])
                expect((await submit(host, { inReplyTo: 'https://elsewhere.example/feed.json#1' })).status).toMatchObject({ code: 'in-reply-to-mismatch' });
            expect(checks).toEqual([]);
        });

        it('publishes nothing if the checker fails, and keeps what waits in the queue', async () => {
            setup({ moderation: { mode: 'manual' } });
            check = () => 200;
            expect((await submit('bob.example')).status).toEqual({ status: 'pending' });
            now += 60_000;
            check = () => 500;
            expect((await submit('bob.example', { markdown: 'Edited' })).status).toMatchObject({ status: 'failure', code: 'access-check-failed' });
            expect(await readQueue('comments/news')).toHaveLength(1);
        });

        it('sends no mentions for its comments', async () => {
            const sent: string[] = [];
            notifyDeps.discover = async host => `https://${host}/mention`;
            notifyDeps.post = async endpoint => { sent.push(endpoint); return 200; };
            setup({}, { sendMentions: true });
            await submit('alice.example', { markdown: 'Hello @dave.example' });
            await whenNotified();
            expect(sent).toEqual([]);
            setup({ restricted: false }, { sendMentions: true });
            await submit('alice.example', { markdown: 'Hello @dave.example' });
            await whenNotified();
            expect(sent).toEqual(['https://dave.example/mention']);
        });
    });
});
