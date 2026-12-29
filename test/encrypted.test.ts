// encrypted submissions: decrypting, source_key, and what must not get out.
process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import { createCipheriv, randomBytes } from 'crypto';
import request from 'supertest';
import { createApp } from '../controller';
import { rerateUnrated } from '../handler/mention';
import { decryptSource } from '../lib/encrypted';
import { setLogSilent } from '../lib/log';
import { ModeratedSubmission } from '../lib/moderation';
import { processorDeps } from '../lib/processor';
import { whenIdle } from '../lib/queue';
import { clearStatuses } from '../lib/status';
import { readQueue } from '../lib/storage';
import { ADMIN_TOKEN, FeedItemSpec, jsonFeed, rssFeed, testConfig } from './helpers';

// The test vector of Encrypted Submissions.
const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const JWE = {
    protected: 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIiwiY3R5IjoiYXBwbGljYXRpb24vZmVlZCtqc29uIn0',
    iv: 'ICEiIyQlJicoKSor',
    ciphertext: 'qRjQFR7rc2F0XnjsqWyAiaNzw7Pt8wyACpMJdmflLG5a-IB2_UxatDvMQKN6JT28i16A67gGDyKhDxJ4IsYo8fpPuW775Mes0BHLTt9_A0O2ugImm9nlcaE7p0RuQ-q5eiAMbOq0AWJEvogl_IWiZgLy6mCrpY1kPqBif5n-1kce3l_2T5pzwl-gjR5nUjLDr6tGRb_99OlfZZJJ77a14r-UUUawilnmktinn9YHKonWzuH5aePvHUvgzoTGGvOKw4NWNlSm5H91PZWez_OL7O0F1T7m_zO_IZ8pfGd0ay0cNE6rvU9f3HNE-7HJ1rAx6l-SqRMqJROeHyFVK1RY1g',
    tag: 'u_LI2yVi64Vq3pq9xne1vg',
};
const OTHER_KEY = randomBytes(32).toString('base64url');
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const change = (s: string) => (s[0] == 'A' ? 'B' : 'A') + s.slice(1);

function encrypt(feed: string): { body: string, key: string } {
    const key = randomBytes(32), iv = randomBytes(12), header = b64({ alg: 'dir', enc: 'A256GCM' });
    const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(header));
    const ciphertext = Buffer.concat([cipher.update(feed.padEnd(2048)), cipher.final()]);
    return {
        body: JSON.stringify({ protected: header, iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') }),
        key: key.toString('base64url'),
    };
}

describe('decryptSource()', () => {
    const code = (jwe: any, key?: string) => decryptSource(typeof jwe == 'string' ? jwe : JSON.stringify(jwe), key).then(() => 'ok', err => err.code);

    it('decrypts the test vector', async () => {
        const text = await decryptSource(JSON.stringify(JWE), KEY);
        expect(Buffer.byteLength(text)).toBe(256);
        expect(JSON.parse(text).items[0]).toMatchObject({ id: 'c-1', content_text: '👍' });
    });

    it('rejects changed files, other keys and short tags', async () => {
        for (const member of ['iv', 'ciphertext', 'tag'] as const)
            expect(await code({ ...JWE, [member]: change(JWE[member]) }, KEY)).toBe('decryption-failed');
        expect(await code({ ...JWE, tag: JWE.tag.slice(0, -1) + 'h' }, KEY)).toBe('decryption-failed');
        expect(await code({ ...JWE, protected: b64({ alg: 'dir', enc: 'A256GCM' }) }, KEY)).toBe('decryption-failed');
        expect(await code(JWE, OTHER_KEY)).toBe('decryption-failed');
        expect(await code({ ...JWE, tag: Buffer.from(JWE.tag, 'base64url').subarray(0, 4).toString('base64url') }, KEY)).toBe('decryption-failed');
        expect(await code({ ...JWE, iv: undefined }, KEY)).toBe('decryption-failed');
    });

    it('rejects what Encrypted Submissions does not define', async () => {
        for (const header of [{ zip: 'DEF' }, { crit: ['x'] }, { alg: 'A256KW' }, { enc: 'A128GCM' }])
            expect(await code({ ...JWE, protected: b64({ alg: 'dir', enc: 'A256GCM', ...header }) }, KEY)).toBe('encryption-unsupported');
        expect(await code({ ...JWE, protected: change(JWE.protected) }, KEY)).toBe('encryption-unsupported');
        expect(await code({ ...JWE, recipients: [] }, KEY)).toBe('encryption-unsupported');
    });

    it('needs both a key and an encrypted source, or neither', async () => {
        expect(await code(JWE)).toBe('source-key-missing');
        expect(await code('{"version": "https://jsonfeed.org/version/1.1", "items": []}', KEY)).toBe('decryption-failed');
        expect(await code('<rss/>', KEY)).toBe('decryption-failed');
        expect(await decryptSource('<rss/>')).toBe('<rss/>');
    });
});

const G = 'https://rm.example/groups/twowaves';
const ALICE = 'https://alice.example/feed.xml';
const SECRET = 'https://bob.example/appdata/app.example/encrypted/Vb3kQ9xT2mLr7WcZ5nYd8A.json';
const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };

describe('encrypted submissions', () => {
    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let sources: Record<string, { status: number, body: string }>;
    let fetched: string[];
    let rated: ModeratedSubmission[];
    let rating: { acceptable: number, categories: string[], reason: string } | undefined;
    let post: string;
    const originalDeps = { ...processorDeps };

    async function setup(groupOverrides: any = {}, top: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig({ submissionRules: { general: { allowEdit: true, allowDelete: true } }, moderators: ['alice.example'], ...groupOverrides }, {}, top));
        app = createApp({ happyServer: false });
        sources[ALICE] = { status: 200, body: rssFeed([{ guid: 'p1', title: 'Hello', markdown: 'My first post', inReplyTo: `${G}/posts.xml`, account: '@alice.example' }]) };
        post = `${G}/posts.json#${(await submit({ source: ALICE, target: `${G}/posts.xml` })).guid}`;
    }

    const send = (params: any, path = 'groups/twowaves/comment') => request(app).post('/' + path).type('form').send(params);
    const statusOf = async (guid: string) => (await request(app).get(`/groups/twowaves/status/${guid}`)).body;
    async function submit(params: any) {
        const res = await send(params);
        expect(res.status).toBe(201);
        await whenIdle();
        return { guid: res.body.guid as string, status: await statusOf(res.body.guid) };
    }

    // Publishes the items encrypted, and returns the webmention for the first.
    function publish(...items: Partial<FeedItemSpec>[]) {
        const { body, key } = encrypt(jsonFeed(items.map(i => ({ guid: 'c1', html: '<p>Our secret</p>', inReplyTo: post, account: '@bob.example', ...i }))));
        sources[SECRET] = { status: 200, body };
        return { source: `${SECRET}#c1`, target: post, source_key: key };
    }

    const comments = async () => (await request(app).get(`/groups/twowaves/comments/${post.split('#')[1]}/comments.json`)).body.items;

    beforeEach(async () => {
        sources = {};
        fetched = [];
        rated = [];
        rating = undefined;
        processorDeps.fetchFeed = async (source: string) => {
            const url = new URL(source);
            url.hash = '';
            fetched.push(url.href);
            return sources[url.href] ?? { status: 404, body: '' };
        };
        processorDeps.rate = async (_space, s) => {
            rated.push(s);
            return rating;
        };
        await setup();
    });

    afterEach(async () => {
        await whenIdle();
        Object.assign(processorDeps, originalDeps);
        clearStatuses();
        cleanup();
        cleanup = undefined as any;
    });

    it('are announced in feeds with an https endpoint only', async () => {
        expect((await request(app).get('/groups/twowaves/posts.json')).body._submissions.encryption).toEqual(['A256GCM']);
        for (const path of ['groups/twowaves/posts.xml', 'comments/blog/submissions.xml'])
            expect((await request(app).get('/' + path)).text).toContain('<rm:encryption>A256GCM</rm:encryption>');
        cleanup();
        ({ cleanup } = testConfig({}, {}, { baseUrl: 'http://localhost:3040' }));
        expect((await request(app).get('/groups/twowaves/posts.json')).body._submissions).not.toHaveProperty('encryption');
        expect((await request(app).get('/groups/twowaves/posts.xml')).text).not.toContain('rm:encryption');
        const res = await send({ source: SECRET, target: 'http://localhost:3040/groups/twowaves/posts.json', source_key: KEY });
        expect([res.status, res.body.type]).toEqual([400, 'InvalidRequest']);
    });

    it('are published like others, without the address of their source', async () => {
        const { status } = await submit(publish({ link: SECRET + '#c1' }));
        expect(status).toMatchObject({ status: 'success' });
        const [item] = await comments();
        expect(item).toMatchObject({ content_html: '<p>Our secret</p>', _source: { accounts: { socialspec: '@bob.example' } } });
        expect(JSON.stringify(item)).not.toContain('Vb3kQ9xT2mLr7WcZ5nYd8A');
    });

    it('take the parameters as JSON too, and RSS feeds', async () => {
        const { body, key } = encrypt(rssFeed([{ guid: 'c1', html: '<p>As RSS</p>', inReplyTo: post, account: '@bob.example' }]));
        sources[SECRET] = { status: 200, body };
        expect((await request(app).post('/groups/twowaves/comment').send({ source: SECRET + '#c1', target: post, source_key: key })).status).toBe(201);
        await whenIdle();
        expect((await comments())[0].content_html).toBe('<p>As RSS</p>');
    });

    it('reject invalid and repeated keys, and keys for mentions', async () => {
        const params = publish({});
        for (const source_key of ['short', '', KEY + '=', KEY.slice(0, 42), '+' + KEY.slice(1), '/' + KEY.slice(1), [KEY, KEY]]) {
            const res = await send({ ...params, source_key });
            expect([res.status, res.body.type]).toEqual([400, 'InvalidRequest']);
        }
        expect((await request(app).post('/groups/twowaves/comment').send({ ...params, source_key: 42 })).status).toBe(400);
        cleanup();
        ({ cleanup } = testConfig({}, { submissionRules: { mentions: true } }));
        const res = await send({ source: SECRET, target: 'https://blog.example/feed.xml#1', source_key: KEY }, 'comments/blog/mention');
        expect([res.status, res.body.message]).toEqual([400, expect.stringContaining('source_key')]);
    });

    it('can be edited and deleted; webmentions with a wrong key or without one change nothing', async () => {
        const { guid } = await submit(publish({}));
        const { source_key: _key, ...params } = publish({ html: '<p>Another text</p>' });
        expect((await submit(params)).status).toMatchObject({ status: 'failure', code: 'source-key-missing' });
        expect((await submit({ ...params, source_key: OTHER_KEY })).status).toMatchObject({ status: 'failure', code: 'decryption-failed' });
        expect((await comments())[0].content_html).toBe('<p>Our secret</p>');

        expect(await submit(publish({ html: '<p>Our new secret</p>' }))).toMatchObject({ guid, status: { status: 'success' } });
        expect((await comments()).map((c: any) => c.content_html)).toEqual(['<p>Our new secret</p>']);
        expect((await submit(publish())).status).toEqual({ status: 'deleted' });
        expect(await comments()).toEqual([]);
    });

    it('are deleted with a 410 without a key, but not with a 404', async () => {
        const { source, target } = publish({});
        await submit(publish({}));
        delete sources[SECRET];
        expect((await submit({ source, target })).status).toMatchObject({ status: 'failure', code: 'fetch-failed' });
        expect(await comments()).toHaveLength(1);
        sources[SECRET] = { status: 410, body: '' };
        expect((await submit({ source, target })).status).toEqual({ status: 'deleted' });
    });

    it('have one item per file, for the target they name, without further pages', async () => {
        expect((await submit(publish({}, { guid: 'c2' }))).status).toMatchObject({ code: 'ambiguous-source' });
        expect((await submit(publish({ inReplyTo: `${G}/posts.json#other12345` }))).status).toMatchObject({ code: 'in-reply-to-mismatch' });
        const { body, key } = encrypt(jsonFeed([], undefined, { next_url: 'https://bob.example/next.json' }));
        sources[SECRET] = { status: 200, body };
        expect((await submit({ source: SECRET + '#c1', target: post, source_key: key })).status).toMatchObject({ code: 'item-not-found' });
        expect(fetched).not.toContain('https://bob.example/next.json');
    });

    it('stay in the processing queue when others with a wrong key come in', async () => {
        const params = publish({});
        const { source_key: _key, ...without } = params;
        // The first one is processed while the others are accepted.
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const fetchFeed = processorDeps.fetchFeed;
        processorDeps.fetchFeed = async (...args) => gate.then(() => fetchFeed(...args));
        for (const same of [{ ...params, source_key: OTHER_KEY }, params, without]) {
            expect((await send(same)).status).toBe(201);
            expect((await send(same)).status).toBe(400);
        }
        expect((await send({ ...params, source_key: KEY, target: `${G}/posts.xml` })).status).toBe(400);
        release();
        await whenIdle();
        expect((await comments()).map((c: any) => c.content_html)).toEqual(['<p>Our secret</p>']);
        // Nothing is left of them.
        expect((await submit(params)).status).toMatchObject({ status: 'success' });
    });

    it('quote nothing on the status page', async () => {
        for (const item of [
            { html: '<p><a href="javascript:mysecret">x</a></p>' }, { html: '<mysecret>x</mysecret>' }, { html: '<p>x</p> <mysecret' }, { title: 'mysecret' },
            { account: '@mysecret.example' }, { inReplyTo: 'https://mysecret.example/' },
        ]) {
            const { status } = await submit(publish(item));
            expect(status.status).toBe('failure');
            expect(JSON.stringify(status)).not.toContain('mysecret');
        }
        const { body, key } = encrypt('{"mysecret": mysecret}');
        sources[SECRET] = { status: 200, body };
        const { status } = await submit({ source: SECRET, target: post, source_key: key });
        expect(status).toMatchObject({ code: 'invalid-feed' });
        expect(JSON.stringify(status)).not.toContain('mysecret');
        // Unencrypted ones do as before.
        sources[SECRET] = { status: 200, body: jsonFeed([{ guid: 'c1', html: '<mysecret>x</mysecret>', inReplyTo: post, account: '@bob.example' }]) };
        expect((await submit({ source: SECRET + '#c1', target: post })).status.text).toContain('mysecret');
    });

    it('leave no trace of the key or the text in the log, and no key in the storage', async () => {
        const lines: string[] = [];
        const spies = (['log', 'warn', 'error'] as const).map(name => jest.spyOn(console, name).mockImplementation((...args) => { lines.push(args.join(' ')); }));
        setLogSilent(false);
        const params = publish({});
        try {
            await setup({ moderation: { mode: 'manual' } });
            Object.assign(params, publish({}));
            await submit(params);
            await submit({ ...params, source_key: OTHER_KEY });
            // Invalid JSON, which the parser's error quotes.
            const res = await request(app).post('/groups/twowaves/comment').type('json').send('{"source_key": mykey-1234567890}');
            expect([res.status, res.body]).toEqual([400, { type: 'InvalidRequest', message: 'Invalid request body' }]);
        } finally {
            setLogSilent(true);
            spies.forEach(s => s.mockRestore());
        }
        const waiting = JSON.stringify((await request(app).get('/groups/twowaves/admin/submissions').set(admin)).body);
        expect(lines.join('\n')).toContain(SECRET);
        expect(waiting).toContain('Our secret');
        for (const key of [params.source_key, OTHER_KEY])
            expect(lines.join('\n') + waiting).not.toContain(key);
        expect(lines.join('\n')).not.toContain('Our secret');
        expect(lines.join('\n')).toContain('Invalid request body');
        expect(lines.join('\n')).not.toContain('mykey');
    });

    it('set reactions', async () => {
        await setup({ submissionRules: { reactions: '👍' } });
        expect((await submit(publish({ html: '👍' }))).status).toEqual({ status: 'success', reaction: '👍' });
        expect((await submit(publish({ html: '🐈' }))).status).toEqual({ status: 'failure', code: 'reaction-not-allowed', text: 'This reaction is not allowed here' });
    });

    describe('with moderation', () => {
        const inQueue = () => readQueue('groups/twowaves');

        it('wait for a moderator without being sent to the model, unless the space allows it', async () => {
            await setup({ moderation: { mode: 'ai' } });
            rating = { acceptable: 1, categories: [], reason: '' };
            const { guid, status } = await submit(publish({}));
            expect(status).toEqual({ status: 'pending' });
            await rerateUnrated();
            await whenIdle();
            expect(rated).toEqual([]);
            expect(await inQueue()).toHaveLength(1);
            // A wrong key changes nothing.
            expect((await submit({ ...publish({}), source_key: OTHER_KEY })).status).toMatchObject({ code: 'decryption-failed' });
            expect((await request(app).post(`/groups/twowaves/admin/items/${guid}/approve`).set(admin)).status).toBe(200);
            expect(await comments()).toHaveLength(1);

            await setup({ moderation: { mode: 'ai', encrypted: true } });
            expect((await submit(publish({}))).status).toMatchObject({ status: 'success' });
            expect(rated).toEqual([expect.objectContaining({ kind: 'comment', text: '<p>Our secret</p>', account: '@bob.example' })]);
        });

        it('are rated again from the queue, without their source', async () => {
            await setup({ moderation: { mode: 'ai', encrypted: true, review: true } });
            const { guid, status } = await submit(publish({}));
            expect(status).toEqual({ status: 'pending' });
            delete sources[SECRET];
            fetched = [];
            const rerate = async () => {
                await rerateUnrated();
                await whenIdle();
            };
            await rerate();
            expect(await inQueue()).toHaveLength(1);
            rating = { acceptable: 0.99, categories: [], reason: 'Fine.' };
            await rerate();
            expect(await statusOf(guid)).toMatchObject({ status: 'success' });
            expect(await comments()).toHaveLength(1);
            expect((await inQueue())[0]._rssmention).toMatchObject({ reviewUrl: expect.any(String), moderation: rating });
            expect(rated).toHaveLength(3);
            expect(fetched).toEqual([]);
        });

        it('keep waiting, with the rating, if the model does not find them acceptable later', async () => {
            await setup({ moderation: { mode: 'ai', encrypted: true } });
            await submit(publish({}));
            rating = { acceptable: 0.1, categories: ['spam'], reason: '' };
            await rerateUnrated();
            await whenIdle();
            expect((await inQueue())[0]._rssmention.moderation).toEqual(rating);
            expect(await comments()).toEqual([]);
        });
    });
});
