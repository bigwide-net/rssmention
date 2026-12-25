import { generateKeyPairSync, createSign } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import request from 'supertest';
import { createApp } from '../controller';
import { spaceStats } from '../handler/dashboard';
import { accessDeps, clearAccessKeys } from '../lib/access';
import { clearProxyCache, proxyDeps } from '../lib/proxy';
import { ConfigError, parseConfig } from '../lib/config';
import { resetDashboardStore } from '../lib/dashboard-store';
import { renderValue } from '../lib/dashboard-pages';
import { time } from '../lib/server-common';
import { clearStats, count, counts, fetcherCount, flushStats, loadStats, recentUserAgents, recordFetch } from '../lib/stats';
import { writeJson } from '../lib/storage';
import { Authenticator } from './authenticator';
import { ADMIN_TOKEN, BASE, testConfig } from './helpers';

const HOST = 'dashboard.rm.example';
const ORIGIN = `https://${HOST}`;
const SECRET = 'bootstrap-secret-0123456789';
const RECOVERY = 'recovery-secret-0123456789';
const TEAM = 'acme.cloudflareaccess.com';
const AUD = 'aud-tag-123';

const optionsIn = (html: string, id: string) => {
    const m = new RegExp(`<script type="application/json" id="${id}">(.*?)</script>`, 's').exec(html);
    if (!m) throw new Error(`no ${id} in the page`);
    return JSON.parse(m[1]);
};
const hiddenIn = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)![1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const cookieOf = (res: request.Response) => (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];

describe('dashboard config', () => {
    const parse = (dashboard: any, top: any = {}) =>
        parseConfig(JSON.stringify({ baseUrl: BASE, groups: { g: { name: 'G', topic: 'T', adminToken: ADMIN_TOKEN } }, dashboard, ...top }), {});

    it('takes the URL of a host of its own', () => {
        expect(parse({ url: ORIGIN }).dashboard).toEqual({ origin: ORIGIN, host: HOST, recentFetchers: 1000 });
        expect(parse({ url: 'http://localhost:3040', recentFetchers: 5 }).dashboard).toEqual({ origin: 'http://localhost:3040', host: 'localhost', recentFetchers: 5 });
        expect(() => parse({ url: ORIGIN, recentFetchers: -1 })).toThrow(/recentFetchers/);
    });

    it('rejects other URLs and hosts that serve feeds or forums', () => {
        expect(() => parse({ url: 'http://dashboard.example' })).toThrow(ConfigError);
        expect(() => parse({ url: `${ORIGIN}/admin` })).toThrow(ConfigError);
        expect(() => parse({ url: 'https://rm.example' })).toThrow(/host of its own/);
        expect(() => parse({ url: 'https://forum.example' }, { forums: [{ host: 'forum.example', name: 'F' }] })).toThrow(/host of its own/);
        expect(() => parse({ url: ORIGIN, extra: 1 })).toThrow(/unknown key/);
    });

    it('takes Cloudflare Access settings', () => {
        expect(parse({ url: ORIGIN, access: { teamDomain: `https://${TEAM}/`, aud: AUD } }).dashboard!.access).toEqual({
            issuer: `https://${TEAM}`, certsUrl: `https://${TEAM}/cdn-cgi/access/certs`, aud: AUD,
        });
        // the emails belong to the members now
        expect(() => parse({ url: ORIGIN, access: { teamDomain: TEAM, aud: AUD, emails: ['tim@example.com'] } })).toThrow(/People page/);
    });
});

describe('stats', () => {
    const originalNow = time.now;
    let cleanup: () => void;
    let now: number;

    beforeEach(() => {
        ({ cleanup } = testConfig());
        clearStats();
        now = Date.UTC(2026, 11, 22, 12, 0);
        time.now = () => new Date(now);
    });
    afterEach(() => {
        time.now = originalNow;
        cleanup();
    });

    it('counts the last hour and the last day', () => {
        count('groups/twowaves', 'posts');
        now += 30 * 60_000;
        count('groups/twowaves', 'posts');
        expect(counts('groups/twowaves', 'posts')).toEqual({ hour: 2, day: 2 });
        now += 45 * 60_000;
        expect(counts('groups/twowaves', 'posts')).toEqual({ hour: 1, day: 2 });
        now += 24 * 3600_000;
        expect(counts('groups/twowaves', 'posts')).toEqual({ hour: 0, day: 0 });
        expect(counts('groups/twowaves', 'comments')).toEqual({ hour: 0, day: 0 });
    });

    it('remembers the latest fetchers, by user agent and address, and groups them by user agent', () => {
        recordFetch('groups/twowaves', 'Reader/1', '1.1.1.1', 3);
        now += 60_000;
        recordFetch('groups/twowaves', 'Reader/1', '2.2.2.2', 3);
        recordFetch('groups/twowaves', 'Bot\u202e/2', '3.3.3.3', 3);
        now += 60_000;
        recordFetch('groups/twowaves', 'Reader/1', '1.1.1.1', 3);
        expect(recentUserAgents('groups/twowaves')).toEqual([
            { ua: 'Reader/1', fetchers: 2, last: now },
            { ua: 'Bot/2', fetchers: 1, last: now - 60_000 },
        ]);
        // 2.2.2.2 fetched longest ago, so it goes first
        now += 60_000;
        recordFetch('groups/twowaves', undefined, '4.4.4.4', 3);
        expect(fetcherCount('groups/twowaves')).toBe(3);
        expect(recentUserAgents('groups/twowaves').map(u => [u.ua, u.fetchers])).toEqual([['', 1], ['Reader/1', 1], ['Bot/2', 1]]);
        recordFetch('groups/twowaves', 'X', '5.5.5.5', 0);
        expect(fetcherCount('groups/twowaves')).toBe(3);
    });

    it('keeps the counts in the data directory', async () => {
        await loadStats();
        count('comments/blog', 'published');
        count('comments/blog', 'published');
        await flushStats();
        clearStats();
        expect(counts('comments/blog', 'published').day).toBe(0);
        await loadStats();
        expect(counts('comments/blog', 'published')).toEqual({ hour: 2, day: 2 });
    });
});

describe('dashboard', () => {
    let app: ReturnType<typeof createApp>;
    let cleanup: () => void;
    let varDir: string;
    let auth: Authenticator;
    const env = { ...process.env };

    const get = (url: string, cookie?: string) => {
        const r = request(app).get(url).set('Host', HOST);
        return cookie ? r.set('Cookie', cookie) : r;
    };
    const post = (url: string, form: Record<string, string>, cookie?: string) => {
        const r = request(app).post(url).set('Host', HOST).set('Origin', ORIGIN).type('form').send(form);
        return cookie ? r.set('Cookie', cookie) : r;
    };

    // Sets up the dashboard with the authenticator's passkey. Returns the session cookie.
    async function setUp(): Promise<string> {
        const page = await post('/setup', { step: 'secret', name: 'Tim', secret: SECRET });
        expect(page.status).toBe(200);
        const registration = await auth.create(optionsIn(page.text, 'passkey-create-options'));
        const res = await post('/setup', { step: 'passkey', setup: hiddenIn(page.text, 'setup'), passkey_registration: registration });
        expect(res.status).toBe(303);
        expect(res.headers.location).toBe('/?welcome');
        return cookieOf(res);
    }

    // A confirmation with the page's options, by the authenticator.
    const confirm = (html: string, a = auth) => a.get(optionsIn(html, 'passkey-get-options'), HOST);

    async function signIn(a = auth): Promise<request.Response> {
        const page = await get('/login');
        return post('/login', { method: 'passkey', passkey: await a.get(optionsIn(page.text, 'passkey-get-options'), HOST) });
    }

    function start(dashboard: any = { url: ORIGIN }, top: any = {}) {
        const t = testConfig({}, { websubToken: 'websub-token-123456' }, { dashboard, ...top });
        cleanup = t.cleanup;
        varDir = t.config.varDir;
        app = createApp({ happyServer: false });
    }

    beforeEach(() => {
        process.env.RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET = SECRET;
        delete process.env.RSSMENTION_DASHBOARD_RECOVERY_SECRET;
        resetDashboardStore();
        clearStats();
        auth = new Authenticator(ORIGIN);
        start();
    });
    afterEach(() => {
        process.env = { ...env };
        cleanup();
    });

    it('answers only on its host', async () => {
        expect((await request(app).get('/groups/twowaves/posts.json').set('Host', 'rm.example')).status).toBe(200);
        expect((await get('/groups/twowaves/posts.json')).status).toBe(404);
        const login = await get('/');
        expect(login.status).toBe(303);
        expect(login.headers.location).toBe('/login');
        expect(login.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('sends to the setup before there is a passkey, and needs the bootstrap secret', async () => {
        expect((await get('/login')).headers.location).toBe('/setup');
        delete process.env.RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET;
        expect((await get('/setup')).status).toBe(503);
        process.env.RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET = SECRET;
        const wrong = await post('/setup', { step: 'secret', name: 'Tim', secret: 'wrong-secret-0123456789' });
        expect(wrong.status).toBe(400);
        expect(wrong.text).toContain('Wrong bootstrap secret');
    });

    it('sets up a passkey once, signs in with it and out', async () => {
        const cookie = await setUp();
        expect(cookie).toMatch(/^__Host-rssmention_dashboard=/);
        const home = await get('/?welcome', cookie);
        expect(home.status).toBe(200);
        expect(home.headers['content-security-policy']).toContain("script-src 'self'");
        expect(home.text).toContain('Two Waves RSS Discussion');
        expect((await get('/setup')).status).toBe(404);

        const out = await post('/logout', {}, cookie);
        expect(out.headers.location).toBe('/login?signed-out');
        expect((await get('/', cookie)).status).toBe(303);

        const res = await signIn();
        expect(res.status).toBe(303);
        expect((await get('/', cookieOf(res))).status).toBe(200);
    });

    it('rejects an unknown passkey, and blocks sign-in after repeated failures', async () => {
        await setUp();
        const other = new Authenticator(ORIGIN);
        await other.create({ rp: { id: HOST }, challenge: 'x' });
        for (let i = 0; i < 5; i++) expect((await signIn(other)).text).toContain('was not accepted');
        expect((await signIn()).text).toContain('Too many failed attempts');
    });

    it('rejects forms from other origins', async () => {
        const res = await request(app).post('/setup').set('Host', HOST).set('Origin', 'https://evil.example').type('form').send({ step: 'secret', secret: SECRET });
        expect(res.status).toBe(403);
    });

    it('shows the requests, comments and WebSub subscriptions of each group and feed', async () => {
        await writeJson(path.join(varDir, 'websub.json'), {
            subscriptions: [
                { topic: `${BASE}/groups/twowaves/posts.json`, callback: 'https://r.example/1', host: 'r.example', expiresAt: Date.now() + 3600_000, createdAt: 0 },
                { topic: `${BASE}/groups/twowaves/posts.xml`, callback: 'https://r.example/2', host: 'r.example', expiresAt: Date.now() + 3600_000, createdAt: 0 },
                { topic: 'https://blog.example/feed.xml', callback: 'https://r.example/3', host: 'r.example', expiresAt: Date.now() + 3600_000, createdAt: 0 },
                { topic: 'https://blog.example/feed.xml', callback: 'https://r.example/4', host: 'r.example', expiresAt: Date.now() - 1, createdAt: 0 },
            ],
        });
        const feeds = request(app);
        await feeds.get('/groups/twowaves/posts.json').set('Host', 'rm.example').expect(200);
        await feeds.get('/groups/twowaves/posts.xml').set('Host', 'rm.example').expect(200);
        await feeds.get('/groups/nope/posts.xml').set('Host', 'rm.example').expect(404);
        await feeds.get('/comments/blog/post/p1.json').set('Host', 'rm.example');
        count('comments/blog', 'published');

        const [group, blog] = await spaceStats((await import('../lib/config')).getConfig());
        expect(group).toMatchObject({ kind: 'group', posts: { hour: 2, day: 2 }, comments: { hour: 0, day: 0 }, subscriptions: 2 });
        expect(blog).toMatchObject({ kind: 'feed', comments: { hour: 1, day: 1 }, published: { hour: 1, day: 1 }, subscriptions: 1 });
        expect(blog.posts).toBeUndefined();

        const home = await get('/', await setUp());
        expect(home.text).toContain('3 active subscriptions');
        expect(home.text).toContain('<dd>2 <small>Last 24 hours</small></dd>');
        expect(home.text).toContain('<dd>3 <small>Active now</small></dd>');
        expect(home.text).toContain('<a class="brand" href="/">rssmention</a>');
    });

    it('marks the fetchers after the first eight to be folded away', async () => {
        for (let i = 0; i < 10; i++)
            recordFetch('groups/twowaves', `Reader/${i}`, '192.0.2.1', 1000);
        const page = await get('/config/groups/twowaves', await setUp());
        expect(page.text.match(/<tr data-fold>/g)).toHaveLength(2);
        expect(page.text.match(/<tr><td><code>Reader\//g)).toHaveLength(8);
        expect(page.text).toContain('No active subscriptions');
    });

    it('shows the user agents of the posts feed\'s fetchers and subscribers, without addresses', async () => {
        await writeJson(path.join(varDir, 'websub.json'), {
            subscriptions: [
                { topic: `${BASE}/groups/twowaves/posts.json`, callback: 'https://r.example/1', host: 'r.example', expiresAt: Date.now() + 3600_000, createdAt: 0,
                    userAgent: 'HubReader/3 (+https://r.example)', renewedAt: Date.UTC(2026, 11, 22, 10, 0) },
                { topic: `${BASE}/groups/twowaves/posts.xml`, callback: 'https://old.example/2', host: 'old.example', expiresAt: Date.now() + 3600_000, createdAt: 0 },
            ],
        });
        for (const ip of ['198.51.100.7', '198.51.100.8'])
            await request(app).get('/groups/twowaves/posts.json').set('Host', 'rm.example').set('User-Agent', 'FeedReader/2 <b>').set('CF-Connecting-IP', ip).expect(200);
        const cookie = await setUp();
        const page = await get('/config/groups/twowaves', cookie);
        expect(page.text).toContain('<code>FeedReader/2 &lt;b&gt;</code></td><td class="num">2</td>');
        expect(page.text).not.toContain('198.51.100');
        expect(page.text).toContain('<code>HubReader/3 (+https://r.example)</code></td><td class="num">1</td><td>2026-12-22 10:00 UTC</td>');
        expect(page.text).toContain('none, or not recorded');
        expect(page.text).not.toContain('r.example/1');
        // a feed published elsewhere has no posts feed here
        const blog = await get('/config/comments/blog', cookie);
        expect(blog.status).toBe(200);
        expect(blog.text).not.toContain('Recent fetchers');
        expect(blog.text).toContain('No active subscriptions');
    });

    it('shows when the last fetch of a proxy\'s source failed', async () => {
        const { fetchFeed: originalFetch, now: originalNow } = proxyDeps;
        let status = 200, clock = Date.now();
        // past the proxy's cache of the source
        const later = () => { clock += 61_000; };
        proxyDeps.now = () => clock;
        proxyDeps.fetchFeed = async () => ({ status, body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'News', items: [] }) } as any);
        try {
            cleanup();
            start({ url: ORIGIN }, { proxy: { news: { name: 'News', adminToken: ADMIN_TOKEN, source: 'https://news.example/feed.json' } } });
            clearProxyCache();
            const feeds = request(app);
            await feeds.get('/proxy/news.json').set('Host', 'rm.example').expect(200);
            const cookie = await setUp();
            expect((await get('/', cookie)).text).not.toContain('fetch-error');

            status = 503;
            later();
            await feeds.get('/proxy/news.json').set('Host', 'rm.example').expect(502);
            const home = await get('/', cookie);
            expect(home.text).toContain('The last fetch of the source failed');
            expect(home.text).toContain('The feed https://news.example/feed.json returned HTTP 503');
            expect(home.text).toContain('Last success:');

            status = 200;
            later();
            await feeds.get('/proxy/news.json').set('Host', 'rm.example').expect(200);
            expect((await get('/', cookie)).text).not.toContain('fetch-error');
        } finally {
            Object.assign(proxyDeps, { fetchFeed: originalFetch, now: originalNow });
        }
    });

    it('shows the configuration without tokens', async () => {
        const cookie = await setUp();
        const config = await get('/config', cookie);
        expect(config.status).toBe(200);
        expect(config.text).toContain('/config/groups/twowaves');
        const group = await get('/config/groups/twowaves', cookie);
        expect(group.text).toContain('set (hidden)');
        expect(group.text).not.toContain(ADMIN_TOKEN);
        expect(group.text).toContain(`${BASE}/groups/twowaves/posts.json`);
        const blog = await get('/config/comments/blog', cookie);
        expect(blog.text).not.toContain('websub-token-123456');
        expect(blog.text).toContain(`${BASE}/comments/blog/websub`);
        expect((await get('/config/groups/nope', cookie)).status).toBe(404);
    });

    it('renders config values for people', () => {
        expect(renderValue({ adminToken: 'x', list: ['a', 'b'], on: true, image: { ext: 'png', contentType: 'image/png', data: Buffer.alloc(2048) } }))
            .toBe('<dl class="config"><dt>adminToken</dt><dd><span class="secret">set (hidden)</span></dd><dt>list</dt><dd>a, b</dd>'
                + '<dt>on</dt><dd>yes</dd><dt>image</dt><dd>image/png, 2.0 KB</dd></dl>');
        expect(renderValue('<b>')).toBe('&lt;b&gt;');
    });

    it('adds and removes passkeys with a confirmation', async () => {
        const cookie = await setUp();
        let page = await get('/account', cookie);
        expect(page.text).toContain('Your only way to sign in');
        expect((await post('/account', { action: 'add-passkey', passkey: '{}' }, cookie)).text).toContain('not confirmed');

        page = await get('/account', cookie);
        const confirm = await auth.get(optionsIn(page.text, 'passkey-get-options'), HOST);
        const add = await post('/account', { action: 'add-passkey', passkey: confirm }, cookie);
        expect(add.status).toBe(200);
        const second = new Authenticator(ORIGIN);
        const registered = await post('/account', {
            action: 'register-passkey', add: hiddenIn(add.text, 'add'), passkey_registration: await second.create(optionsIn(add.text, 'passkey-create-options')),
        }, cookie);
        expect(registered.headers.location).toBe('/account?done=added');
        expect((await signIn(second)).status).toBe(303);

        page = await get('/account', cookie);
        const id = Buffer.from(auth.credentialId).toString('base64url');
        const removed = await post('/account', { action: 'remove-passkey', id, passkey: await second.get(optionsIn(page.text, 'passkey-get-options'), HOST) }, cookie);
        expect(removed.headers.location).toBe('/account?done=removed');
        expect((await signIn()).text).toContain('was not accepted');
    });

    it('recovers with the recovery secret, once', async () => {
        await setUp();
        expect((await get('/recover')).status).toBe(404);
        process.env.RSSMENTION_DASHBOARD_RECOVERY_SECRET = RECOVERY;
        const choose = await post('/recover', { step: 'secret', secret: RECOVERY });
        expect(choose.text).toContain('Tim');
        const memberId = /name="member" value="([^"]+)"/.exec(choose.text)![1];
        const page = await post('/recover', { step: 'member', recover: hiddenIn(choose.text, 'recover'), member: memberId });
        const fresh = new Authenticator(ORIGIN);
        const done = await post('/recover', {
            step: 'passkey', recover: hiddenIn(page.text, 'recover'), passkey_registration: await fresh.create(optionsIn(page.text, 'passkey-create-options')),
        });
        expect(done.text).toContain('Access recovered');
        expect((await signIn(fresh)).status).toBe(303);
        expect((await signIn()).text).toContain('was not accepted');
        expect((await post('/recover', { step: 'secret', secret: RECOVERY })).text).toContain('used already');
    });

    describe('people', () => {
        // The admin invites Ann. Returns her session, her authenticator and her member id.
        async function invite(admin: string, role = 'viewer') {
            let page = await get('/people', admin);
            expect((await post('/people', { action: 'invite', name: 'Ann', role, passkey: '{}' }, admin)).text).toContain('not confirmed');
            page = await post('/people', { action: 'invite', name: 'Ann', role, passkey: await confirm(page.text) }, admin);
            expect(page.text).toContain('The invitation for Ann is ready');
            const link = /value="(https:\/\/[^"]+\/invite\?t=[^"]+)"/.exec(page.text)![1];
            const join = await get(link.slice(ORIGIN.length));
            expect(join.text).toContain('Welcome, Ann');
            const ann = new Authenticator(ORIGIN);
            const joined = await post('/invite', { join: hiddenIn(join.text, 'join'), passkey_registration: await ann.create(optionsIn(join.text, 'passkey-create-options')) });
            expect(joined.headers.location).toBe('/?joined');
            // the link works once
            expect((await get(link.slice(ORIGIN.length))).status).toBe(404);
            const people = (await get('/people', admin)).text;
            const id = decodeURIComponent(/href="\/people\?member=([^"]+)"/g.exec(people.slice(people.indexOf('Ann')))![1]);
            return { cookie: cookieOf(joined), ann, id };
        }

        it('invites a viewer, who sees the dashboard but can\'t change people', async () => {
            const admin = await setUp();
            const { cookie } = await invite(admin);
            expect((await get('/?joined', cookie)).text).toContain('You are a member now');
            const people = await get('/people', cookie);
            expect(people.text).toContain('Only admins can invite people');
            expect(people.text).toContain('Tim');
            expect((await post('/people', { action: 'invite', name: 'Eve', role: 'admin' }, cookie)).status).toBe(403);
        });

        it('changes roles and removes members, but never the last admin', async () => {
            const admin = await setUp();
            const { cookie, ann, id } = await invite(admin);
            const tim = decodeURIComponent(/href="\/people\?member=([^"]+)"/.exec((await get('/people', admin)).text)![1]);
            let page = await get(`/people?member=${encodeURIComponent(tim)}`, admin);
            expect((await post('/people', { action: 'role', member: tim, role: 'viewer', passkey: await confirm(page.text) }, admin)).text).toContain('last admin');
            page = await get(`/people?member=${encodeURIComponent(id)}`, admin);
            expect((await post('/people', { action: 'role', member: id, role: 'admin', passkey: await confirm(page.text) }, admin)).headers.location).toContain('done=role');

            // Ann, an admin now, removes Tim
            page = await get(`/people?member=${encodeURIComponent(tim)}`, cookie);
            expect((await post('/people', { action: 'remove', member: tim, passkey: await confirm(page.text, ann) }, cookie)).headers.location).toBe('/people?done=removed');
            expect((await get('/', admin)).status).toBe(303);
            expect((await signIn()).text).toContain('was not accepted');
            page = await get(`/people?member=${encodeURIComponent(id)}`, cookie);
            expect((await post('/people', { action: 'remove', member: id, passkey: await confirm(page.text, ann) }, cookie)).text).toContain('last admin');
        });

        it('makes passkey links for members who lost theirs, and revokes links', async () => {
            const admin = await setUp();
            const { id } = await invite(admin);
            let page = await get(`/people?member=${encodeURIComponent(id)}`, admin);
            page = await post('/people', { action: 'passkey-link', member: id, passkey: await confirm(page.text) }, admin);
            expect(page.text).toContain('The passkey link for Ann is ready');
            const link = /value="(https:\/\/[^"]+\/invite\?t=[^"]+)"/.exec(page.text)![1].slice(ORIGIN.length);
            const join = await get(link);
            expect(join.text).toContain('A new passkey for Ann');
            const phone = new Authenticator(ORIGIN);
            const added = await post('/invite', { join: hiddenIn(join.text, 'join'), passkey_registration: await phone.create(optionsIn(join.text, 'passkey-create-options')) });
            expect(added.headers.location).toBe('/account?done=added');
            const res = await signIn(phone);
            expect((await get('/account', cookieOf(res))).text).toContain('Your account');
            expect((await get('/people', admin)).text).toContain('2 passkey(s)');

            page = await get('/people', admin);
            page = await post('/people', { action: 'invite', name: 'Bob', role: 'viewer', passkey: await confirm(page.text) }, admin);
            const bob = /value="(https:\/\/[^"]+\/invite\?t=[^"]+)"/.exec(page.text)![1].slice(ORIGIN.length);
            const hash = /name="invitation" value="([^"]+)"/.exec((await get('/people', admin)).text)![1];
            expect((await post('/people', { action: 'revoke', invitation: hash }, admin)).headers.location).toBe('/people?done=revoked');
            expect((await get(bob)).status).toBe(404);
        });

        it('takes over the single admin of the first version', async () => {
            const cookie = await setUp();
            const file = path.join(varDir, 'dashboard.json');
            const v2 = JSON.parse(readFileSync(file, 'utf8'));
            const [m] = v2.members;
            writeFileSync(file, JSON.stringify({ userId: m.id, passkeys: m.passkeys, sessions: v2.sessions.map(({ memberId, ...s }: any) => s) }));
            resetDashboardStore();
            const people = await get('/people', cookie);
            expect(people.status).toBe(200);
            expect(people.text).toContain('Admin (you)');
            expect((await signIn()).status).toBe(303);
        });
    });

    describe('with Cloudflare Access', () => {
        const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const jwt = (payload: object) => {
            const part = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
            const data = `${part({ alg: 'RS256', kid: 'k1' })}.${part(payload)}`;
            return `${data}.${createSign('RSA-SHA256').update(data).sign(privateKey).toString('base64url')}`;
        };
        const token = (email: string) => jwt({ iss: `https://${TEAM}`, aud: [AUD], email, exp: Date.now() / 1000 + 600 });
        const originalFetch = accessDeps.fetch;

        beforeEach(() => {
            clearAccessKeys();
            accessDeps.fetch = async () => new Response(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' }] }));
            cleanup();
            start({ url: ORIGIN, access: { teamDomain: TEAM, aud: AUD } });
        });
        afterEach(() => { accessDeps.fetch = originalFetch; });

        // The first admin adds Kim, who signs in with Cloudflare Access as tim@example.com.
        async function addAccessMember(role = 'viewer') {
            const cookie = await setUp();
            const page = await get('/people', cookie);
            const res = await post('/people', { action: 'add-access', name: 'Kim', email: 'Tim@Example.com', role, passkey: await confirm(page.text) }, cookie);
            expect(res.status).toBe(303);
            return cookie;
        }

        it('signs in members by their emails, and no others', async () => {
            await addAccessMember();
            const res = await get('/login').set('Cf-Access-Jwt-Assertion', token('Tim@example.com'));
            expect(res.status).toBe(303);
            const cookie = cookieOf(res);
            expect((await get('/', cookie)).status).toBe(200);
            expect((await get('/account', cookie)).text).toContain('Cloudflare Access as tim@example.com');

            const other = await get('/login').set('Cf-Access-Jwt-Assertion', token('eve@example.com'));
            expect(other.status).toBe(200);
            expect(other.text).toContain('no member signs in with it');
            const forged = await get('/login').set('Cf-Access-Jwt-Assertion', token('tim@example.com').slice(0, -4) + 'AAAA');
            expect(forged.status).toBe(200);
        });

        it('offers a button after signing out', async () => {
            await addAccessMember();
            const res = await get('/login?signed-out').set('Cf-Access-Jwt-Assertion', token('tim@example.com'));
            expect(res.status).toBe(200);
            expect(res.text).toContain('Continue as tim@example.com');
            const signedIn = await post('/login', { method: 'access' }).set('Cf-Access-Jwt-Assertion', token('tim@example.com'));
            expect(signedIn.status).toBe(303);
        });

        it('lets a member without a passkey make one only through Access, and ends sessions when the address is removed', async () => {
            const admin = await addAccessMember('admin');
            const kim = cookieOf(await get('/login').set('Cf-Access-Jwt-Assertion', token('tim@example.com')));
            // without a passkey, an admin can't confirm changes
            expect((await get('/people', kim)).text).toContain('You have none yet');
            expect((await post('/account', { action: 'first-passkey' }, kim)).text).toContain('Sign in through Cloudflare Access');
            const add = await post('/account', { action: 'first-passkey' }, kim).set('Cf-Access-Jwt-Assertion', token('tim@example.com'));
            const kimKey = new Authenticator(ORIGIN);
            const registered = await post('/account', {
                action: 'register-passkey', add: hiddenIn(add.text, 'add'), passkey_registration: await kimKey.create(optionsIn(add.text, 'passkey-create-options')),
            }, kim);
            expect(registered.headers.location).toBe('/account?done=added');

            const kimId = /\/people\?member=([^"&]+)/.exec((await get('/people', admin)).text.split('Kim')[1])![1];
            const page = await get(`/people?member=${kimId}`, admin);
            const removed = await post('/people', { action: 'remove-access', member: decodeURIComponent(kimId), email: 'tim@example.com', passkey: await confirm(page.text) }, admin);
            expect(removed.headers.location).toContain('done=access-removed');
            expect((await get('/', kim)).status).toBe(303);
            expect((await signIn(kimKey)).status).toBe(303);
        });
    });
});
