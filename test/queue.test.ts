process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import { generateKeyPairSync, KeyObject, randomUUID, sign } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { createApp } from '../controller';
import { clearIdentityCaches, IDENTITY_KEYS_REL, identityDeps, ISSUER_PROP } from '../lib/identity';
import { rerateUnrated, RERATE_MAX_TIMES } from '../handler/mention';
import { processorDeps } from '../lib/processor';
import { whenIdle } from '../lib/queue';
import { clearStatuses } from '../lib/status';
import { putInQueue, readQueue } from '../lib/storage';
import { ADMIN_TOKEN, FeedItemSpec, jsonFeed, rssFeed, testConfig } from './helpers';

const G = 'https://rm.example/groups/twowaves';
const ALICE = 'https://alice.example/feed.xml';
const BOB = 'https://bob.example/feed.json';
const AUD = 'https://rm.example';

// Identity Tokens issuers: each host's host-meta.json links its JWK Set and names its issuer. pupsonly.example has a
// PUPS server (PUPS) that issues no identity tokens, and nometa.example no host-meta.json at all.
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const documents = (host: string): Record<string, any> => ({
    [`https://${host}/.well-known/host-meta.json`]: {
        links: [
            { rel: 'https://bigwide.net/ns/personal-storage', href: `https://${host}/pups/config.json` },
            ...(host == 'pupsonly.example' ? [] : [{
                rel: IDENTITY_KEYS_REL, type: 'application/jwk-set+json', href: `https://${host}/pups/jwks.json`, properties: { [ISSUER_PROP]: `https://${host}/pups` },
            }]),
        ],
    },
    [`https://${host}/pups/config.json`]: { issuer: `https://${host}/pups`, jwks_uri: `https://${host}/pups/jwks.json` },
    [`https://${host}/pups/jwks.json`]: { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] },
});

interface TokenOptions {
    host?: string;
    scope?: string;
    aud?: string;
    iss?: string;
    lifetime?: number;
    age?: number;
    key?: KeyObject;
}

function token({ host = 'mod.example', scope, aud = AUD, iss, lifetime = 60, age = 0, key = keys.privateKey }: TokenOptions = {}): string {
    const now = Math.floor(Date.now() / 1000) - age;
    const part = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = part({ typ: 'at+jwt', alg: 'RS256', kid: 'k1' });
    const body = part({
        iss: iss ?? `https://${host}/pups`, sub: `https://${host}/`, aud, client_id: 'https://reader.example/',
        iat: now, exp: now + lifetime, jti: randomUUID(), ...(scope ? { scope } : {}),
    });
    return `${head}.${body}.${sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}

describe('moderation queue', () => {
    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let sources: Record<string, { status: number, body: string }>;
    let fetched: string[];
    let rating: { acceptable: number, categories: string[], reason: string } | undefined;
    const originalDeps = { ...processorDeps };
    const originalIdentityDeps = { ...identityDeps };

    function setup(moderation: any = { mode: 'manual' }, feedOverrides: any = {}, groupOverrides: any = {}, top: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig({ moderation, moderators: ['mod.example'], ...groupOverrides }, feedOverrides, { moderators: ['@global.example'], ...top }));
        app = createApp({ happyServer: false });
    }

    beforeEach(() => {
        setup();
        sources = {};
        fetched = [];
        rating = undefined;
        processorDeps.fetchFeed = async (source: string) => {
            const url = new URL(source);
            url.hash = '';
            return sources[url.href] ?? { status: 404, body: '' };
        };
        processorDeps.rate = async () => rating;
        identityDeps.fetchJson = async (url: string) => {
            fetched.push(url);
            const host = new URL(url).hostname;
            const doc = host == 'nometa.example' ? undefined : documents(host)[url];
            if (!doc) throw new Error(`${url} returned HTTP 404`);
            return { json: doc };
        };
    });

    afterEach(async () => {
        await whenIdle();
        Object.assign(processorDeps, originalDeps);
        Object.assign(identityDeps, originalIdentityDeps);
        clearIdentityCaches();
        clearStatuses();
        cleanup();
        cleanup = undefined as any;
    });

    const alicePost = (overrides: Partial<FeedItemSpec> = {}): FeedItemSpec => ({
        guid: 'p1', title: 'Hello group', markdown: 'My first post', inReplyTo: `${G}/posts.xml`, account: '@alice.example', author: 'Alice', ...overrides,
    });
    const bobComment = (guid: string, inReplyTo: string, overrides: Partial<FeedItemSpec> = {}): FeedItemSpec => ({
        guid, markdown: `Comment ${guid}`, inReplyTo, account: '@bob.example', author: 'Bob', ...overrides,
    });

    async function submit(source: string, target: string, path = '/groups/twowaves') {
        const res = await request(app).post(`${path}/comment`).type('form').send({ source, target });
        expect(res.status).toBe(201);
        await whenIdle();
        return { guid: res.body.guid as string, status: (await request(app).get(`${path}/status/${res.body.guid}`)).body };
    }

    async function submitPost(item: Partial<FeedItemSpec> = {}) {
        sources[ALICE] = { status: 200, body: rssFeed([alicePost(item)]) };
        return submit(ALICE, `${G}/posts.xml`);
    }

    const posts = async () => (await request(app).get('/groups/twowaves/posts.json')).body.items;
    const queue = (t = token({ scope: 'read', lifetime: 3600 }), path = '/groups/twowaves') =>
        request(app).get(`${path}/queue.json`).set('Authorization', `Bearer ${t}`);
    const act = (action: 'approve' | 'reject' | 'dismiss', guid: string, values: any = {}, t = token(), path = '/groups/twowaves') =>
        request(app).post(`${path}/queue/${action}/${guid}`).set('Authorization', `Bearer ${t}`).send({ id: guid, action, values });
    const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };

    describe('modes', () => {
        it('auto publishes everything at once, without asking the model', async () => {
            setup({ mode: 'auto' });
            let rated = 0;
            processorDeps.rate = async () => {
                rated++;
                return undefined;
            };
            const { status } = await submitPost();
            expect(status).toMatchObject({ status: 'success' });
            expect(await posts()).toHaveLength(1);
            expect(rated).toBe(0);
            expect((await queue()).body.items).toEqual([]);
        });

        it('manual queues everything, with status pending', async () => {
            const { guid, status } = await submitPost();
            expect(status).toEqual({ status: 'pending' });
            expect(await posts()).toEqual([]);
            expect((await queue()).body.items.map((i: any) => i.id)).toEqual([guid]);
        });

        it('ai publishes above autoApproveAbove and keeps the rating', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.8 });
            rating = { acceptable: 0.9, categories: [], reason: 'Fine.' };
            const { guid, status } = await submitPost();
            expect(status).toMatchObject({ status: 'success' });
            expect((await request(app).get(`/groups/twowaves/admin/items/${guid}`).set(admin)).body.item._rssmention.moderation).toEqual(rating);
        });

        it('ai queues at or below autoApproveAbove, with the rating for the moderators', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.8 });
            rating = { acceptable: 0.8, categories: ['spam'], reason: 'Looks like an ad.' };
            const { status } = await submitPost();
            expect(status).toEqual({ status: 'pending' });
            const item = (await queue()).body.items[0];
            expect(item._actions.actions).toContainEqual({ type: 'display', text: 'Post from @alice.example. Auto-moderation: 80 % likely acceptable. Looks like an ad.', style: 'fine', group: 'about' });
            expect(item.content_html).toContain('80 % likely acceptable');
        });

        it('publishes what moderators submit at once, without a rating and without review, in every mode', async () => {
            let rated = 0;
            processorDeps.rate = async () => (rated++, { acceptable: 0, categories: [], reason: '' });
            for (const mode of ['ai', 'manual']) {
                setup({ mode, review: true }, {}, { moderators: ['mod.example', 'alice.example'] });
                const { guid, status } = await submitPost();
                expect(status).toMatchObject({ status: 'success' });
                expect((await request(app).get(`/groups/twowaves/admin/items/${guid}`).set(admin)).body.item._rssmention.moderation).toBeUndefined();
                expect((await queue()).body.items).toEqual([]);
            }
            expect(rated).toBe(0);
            // A global moderator too; everybody else is rated.
            setup({ mode: 'ai' }, {}, {}, { moderators: ['alice.example'] });
            expect((await submitPost()).status).toMatchObject({ status: 'success' });
            setup({ mode: 'ai' });
            expect((await submitPost()).status).toEqual({ status: 'pending' });
            expect(rated).toBe(1);
        });

        it('rates again, in the background, what the model could not rate, and publishes it if acceptable', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.8 });
            const { guid, status } = await submitPost();
            expect(status).toEqual({ status: 'pending' });
            // Still no rating: waits, until RERATE_MAX_TIMES are used up.
            let rated = 0;
            processorDeps.rate = async () => (rated++, undefined);
            for (let i = 0; i <= RERATE_MAX_TIMES; i++) {
                await rerateUnrated();
                await whenIdle();
            }
            expect(rated).toBe(RERATE_MAX_TIMES);
            expect((await queue()).body.items.map((i: any) => i.id)).toEqual([guid]);

            const BOB = 'https://bob.example/feed.xml';
            sources[BOB] = { status: 200, body: rssFeed([alicePost({ guid: 'p2', title: 'Second', account: '@bob.example', author: 'Bob' })]) };
            const second = (await submit(BOB, `${G}/posts.xml`)).guid;
            processorDeps.rate = async () => ({ acceptable: 0.99, categories: [], reason: 'Fine.' });
            await rerateUnrated();
            await whenIdle();
            expect((await request(app).get(`/groups/twowaves/status/${second}`)).body).toMatchObject({ status: 'success' });
            expect((await posts()).map((i: any) => i.id)).toEqual([second]);
            expect((await queue()).body.items.map((i: any) => i.id)).toEqual([guid]);
        });

        it('rates again only what has no rating', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.8 });
            rating = { acceptable: 0.5, categories: [], reason: 'Hm.' };
            await submitPost();
            let rated = 0;
            processorDeps.rate = async () => (rated++, rating);
            await rerateUnrated();
            await whenIdle();
            expect(rated).toBe(0);
        });

        it('ai queues without a rating if the model could not rate', async () => {
            setup({ mode: 'ai' });
            const { status } = await submitPost();
            expect(status).toEqual({ status: 'pending' });
            const item = (await queue()).body.items[0];
            expect(item._actions.actions.filter((a: any) => a.type == 'display')).toHaveLength(1);
        });
    });

    describe('the queue feed', () => {
        it('links to the source of a submission, but not to an encrypted one (Encrypted Submissions)', async () => {
            const { guid } = await submitPost();
            expect((await queue()).body.items[0].content_html).toContain(`<a href="${ALICE}">Post from @alice.example</a>`);
            const [item] = await readQueue('groups/twowaves');
            await putInQueue('groups/twowaves', { ...item, _rssmention: { ...item._rssmention, encrypted: true } });
            const [shown] = (await queue()).body.items;
            expect(shown.id).toBe(guid);
            expect(shown.content_html).toContain('Post from @alice.example');
            expect(JSON.stringify(shown)).not.toContain(ALICE);
        });

        it('has the avatar of the group\'s forum as its icon, the combined queue that of the only forum', async () => {
            const dir = mkdtempSync(path.join(os.tmpdir(), 'rssmention-avatar-'));
            try {
                const avatar = path.join(dir, 'logo.png');
                writeFileSync(avatar, 'png');
                setup(undefined, {}, {}, { forums: [{ host: 'forum.example', name: 'Forum', avatar, groups: ['twowaves'] }] });
                const icon = 'https://forum.example/icon.png';
                expect((await queue()).body).toMatchObject({ icon, favicon: icon });
                expect((await queue(undefined, '')).body).toMatchObject({ icon, favicon: icon });
                // Feed comments belong to no forum.
                expect((await queue(token({ host: 'global.example' }), '/comments/blog')).body.icon).toBeUndefined();
                setup();
                expect((await queue()).body.icon).toBeUndefined();
            } finally {
                rmSync(dir, { recursive: true, force: true });
            }
        });

        it('is a JSON Feed with feed actions for each submission', async () => {
            const { guid } = await submitPost({ markdown: undefined, html: `<p class="without-extension-source-inreplyto">In reply to <a href="${G}/posts.xml">Their fallback</a></p>`
                + '<p>My first post</p><p class="without-extension-actions">sneaky</p>' });
            const res = await queue();
            expect(res.status).toBe(200);
            expect(res.headers['content-type']).toContain('application/feed+json');
            expect(res.headers['cache-control']).toBe('private, no-store');
            expect(res.headers.vary).toContain('Authorization');
            const feed = res.body;
            expect(feed.title).toBe('Two Waves RSS Discussion: moderation queue');
            expect(feed.feed_url).toBe(`${G}/queue.json`);
            expect(feed._actions.templates).toEqual({
                approve: { type: 'button', label: 'Approve', style: 'major', action: `${G}/queue/approve/{id}`, identity: true },
                dismiss: { type: 'button', label: 'Accept', style: 'major', action: `${G}/queue/dismiss/{id}`, identity: true },
                // Only the dialogs that entries open.
                rejection: { type: 'dialog', title: 'Reject the submission', actions: [
                    { type: 'input', name: 'reason', label: 'Reason for rejecting (optional)', maxLength: 500, group: 'reject' },
                    { type: 'display', text: 'The author sees the reason on the submission\'s status page.', style: 'fine', group: 'reject' },
                    { type: 'button', label: 'Cancel', group: 'reject' },
                    { type: 'button', label: 'Reject', style: 'major', action: `${G}/queue/reject/{id}`, identity: true, group: 'reject' },
                ] },
            });
            const [item] = feed.items;
            expect(item).toMatchObject({ id: guid, title: 'Hello group', _source: { inReplyTo: { value: `${G}/posts.xml`, feedTitle: 'Two Waves RSS Discussion' } } });
            expect(item._actions.actions).toEqual([
                { type: 'display', text: 'Post from @alice.example', style: 'fine', group: 'about' },
                { template: 'approve', group: 'decide' },
                { type: 'button', label: 'Reject', dialog: 'rejection', group: 'decide' },
            ]);
            expect(item.content_html).toContain('class="without-extension-actions"');
            expect(item.content_html).not.toContain('sneaky');
            // A submitted "In reply to" line (the former JSON Feed Source fallback) is ordinary content, and nothing is
            // added.
            expect(item.content_html).toMatch(/^<p>In reply to <a href="[^"]+">Their fallback<\/a><\/p><p>My first post<\/p><p class="without-extension-actions">/);
        });

        it('requires an identity token', async () => {
            const res = await request(app).get('/groups/twowaves/queue.json');
            expect(res.status).toBe(401);
            expect(res.headers['www-authenticate']).toBe('Bearer realm="Two Waves RSS Discussion: moderation queue", identity="required"');
            expect(res.headers['access-control-expose-headers']).toContain('WWW-Authenticate');
            expect(res.headers['access-control-expose-headers']).toContain('Authentication-Info');
        });

        it('is only for the space\'s moderators and the global ones', async () => {
            const other = await queue(token({ host: 'other.example' }));
            expect(other.status).toBe(403);
            expect(other.body.message).toBe('@other.example is not a moderator of Two Waves RSS Discussion');
            expect((await queue(token({ host: 'global.example', scope: 'read' }))).status).toBe(200);
            // Action tokens work too
            expect((await queue(token())).status).toBe(200);
        });

        it('rejects bad tokens before fetching anything', async () => {
            for (const t of ['nonsense', token({ aud: 'https://other.example' }), token({ age: 600 }), token({ lifetime: 3600 }), token({ scope: 'write' })]) {
                const res = await queue(t);
                expect(res.status).toBe(401);
                expect(res.headers['www-authenticate']).toContain('error="invalid_token"');
            }
            expect(fetched).toEqual([]);
        });

        it('rejects tokens that the domain\'s issuer did not sign', async () => {
            expect((await queue(token({ key: otherKeys.privateKey }))).body.message).toBe('The token\'s signature is not valid');
            expect((await queue(token({ iss: 'https://evil.example/pups' }))).body.message).toBe('The token was not issued by the issuer of mod.example');
            const res = await queue(token({ host: 'nometa.example' }));
            expect(res.status).toBe(401);
            expect(res.body.message).toContain('The keys of nometa.example could not be found');
        });

        it('finds the keys through the link in host-meta.json alone, not through a PUPS server', async () => {
            const res = await queue(token({ host: 'pupsonly.example' }));
            expect(res.status).toBe(401);
            expect(res.body.message).toContain('pupsonly.example issues no identity tokens');
            expect(fetched).toEqual(['https://pupsonly.example/.well-known/host-meta.json']);
            fetched = [];
            expect((await queue()).status).toBe(200);
            expect(fetched).toEqual(['https://mod.example/.well-known/host-meta.json', 'https://mod.example/pups/jwks.json']);
        });

        it('caches the discovery', async () => {
            await queue();
            await queue();
            expect(fetched).toHaveLength(2);
        });

        it('exists for feedComments spaces too', async () => {
            setup({ mode: 'manual' }, { moderators: ['blogmod.example'], moderation: { mode: 'manual' } });
            expect((await queue(token({ host: 'blogmod.example' }), '/comments/blog')).body.title).toBe('The Blog: moderation queue');
            expect((await queue(token({ host: 'mod.example' }), '/comments/blog')).status).toBe(403);
            expect((await queue(token({ host: 'global.example' }), '/comments/blog')).status).toBe(200);
        });
    });

    describe('actions', () => {
        it('approve publishes the submission', async () => {
            const { guid } = await submitPost();
            const res = await act('approve', guid);
            expect(res.status).toBe(200);
            expect(res.body).toEqual({ actions: [{ type: 'display', text: 'Approved by @mod.example', url: expect.stringContaining(guid) }] });
            expect((await posts()).map((i: any) => i.id)).toEqual([guid]);
            expect((await request(app).get(`/groups/twowaves/status/${guid}`)).body).toMatchObject({ status: 'success' });
            expect((await queue()).body.items).toEqual([]);
            expect((await request(app).get(`/groups/twowaves/admin/items/${guid}`).set(admin)).body.item._rssmention.approvedBy).toBe('mod.example');

            const again = await act('approve', guid);
            expect(again.status).toBe(404);
            expect(again.body.actions).toEqual([{ type: 'display', text: 'This entry was handled already, or withdrawn' }]);
            // Only items under review can be dismissed
            expect((await act('dismiss', guid)).status).toBe(404);
        });

        it('reject fails the submission with the reason', async () => {
            const { guid } = await submitPost();
            const res = await act('reject', guid, { reason: 'Off topic.' }, token({ host: 'global.example' }));
            expect(res.body).toEqual({ actions: [{ type: 'display', text: 'Rejected by @global.example' }] });
            expect((await request(app).get(`/groups/twowaves/status/${guid}`)).body).toMatchObject({ status: 'failure', code: 'moderation-rejected', text: 'Off topic.' });
            expect(await posts()).toEqual([]);
            expect((await queue()).body.items).toEqual([]);
            const failed = (await request(app).get('/groups/twowaves/admin/failed').set(admin)).body.items;
            expect(failed.map((i: any) => [i.id, i._rssmention.rejectedBy])).toEqual([[guid, 'global.example']]);
        });

        it('reject works without a reason', async () => {
            const { guid } = await submitPost();
            expect((await act('reject', guid, { reason: null })).status).toBe(200);
            expect((await request(app).get(`/groups/twowaves/status/${guid}`)).body).toMatchObject({ code: 'moderation-rejected', text: 'A moderator rejected the submission' });
        });

        it('need an action token of a moderator, good for one request', async () => {
            const { guid } = await submitPost();
            const read = await act('approve', guid, {}, token({ scope: 'read', lifetime: 3600 }));
            expect(read.status).toBe(403);
            expect(read.headers['www-authenticate']).toContain('error="insufficient_scope"');
            expect((await act('approve', guid, {}, token({ host: 'other.example' }))).status).toBe(403);
            expect((await request(app).post(`/groups/twowaves/queue/approve/${guid}`).send({ id: guid })).status).toBe(401);

            const t = token();
            expect((await act('reject', guid, {}, t)).status).toBe(200);
            const replayed = await act('reject', guid, {}, t);
            expect(replayed.status).toBe(401);
            expect(replayed.body.message).toBe('The token has been used before');
        });

        it('rejects an id that contradicts the URL', async () => {
            const { guid } = await submitPost();
            const res = await request(app).post(`/groups/twowaves/queue/approve/${guid}`).set('Authorization', `Bearer ${token()}`).send({ id: 'other' });
            expect(res.status).toBe(400);
            expect((await queue()).body.items).toHaveLength(1);
        });
    });

    describe('queued submissions', () => {
        it('stay pending after the statuses in memory are gone', async () => {
            const { guid } = await submitPost();
            clearStatuses();
            expect((await request(app).get(`/groups/twowaves/status/${guid}`)).body).toEqual({ status: 'pending' });
        });

        it('are replaced when the source is submitted again', async () => {
            const { guid } = await submitPost();
            const again = await submitPost({ title: 'Changed title' });
            expect(again.guid).toBe(guid);
            expect(again.status).toEqual({ status: 'pending' });
            expect((await queue()).body.items.map((i: any) => [i.id, i.title])).toEqual([[guid, 'Changed title']]);
        });

        it('are withdrawn when the source answers 410, and stay on a 404 or any other error', async () => {
            const { guid } = await submitPost();
            for (const status of [404, 403, 500]) {
                sources[ALICE] = { status, body: '' };
                expect((await submit(ALICE, `${G}/posts.xml`)).status).toMatchObject({ status: 'failure', code: 'fetch-failed' });
                expect((await queue()).body.items.map((i: any) => i.id)).toEqual([guid]);
            }
            sources[ALICE] = { status: 410, body: '' };
            expect((await submit(ALICE, `${G}/posts.xml`)).status).toEqual({ status: 'deleted' });
            expect((await queue()).body.items).toEqual([]);
            expect((await act('approve', guid)).status).toBe(404);
        });

        it('are dropped when a later version of the item is published', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.5 }, {}, { submissionRules: { general: { allowEdit: true } } });
            rating = { acceptable: 1, categories: [], reason: '' };
            const { guid } = await submitPost();
            rating = { acceptable: 0.1, categories: [], reason: '' };
            expect((await submitPost({ title: 'Risky' })).status).toEqual({ status: 'pending' });
            expect((await queue()).body.items).toHaveLength(1);
            rating = { acceptable: 1, categories: [], reason: '' };
            expect((await submitPost({ title: 'Fine' })).status).toMatchObject({ status: 'success' });
            expect((await queue()).body.items).toEqual([]);
            expect((await posts()).map((i: any) => [i.id, i.title])).toEqual([[guid, 'Fine']]);
        });

        it('are removed with the post they answer', async () => {
            const { guid: post } = await submitPost();
            await act('approve', post);
            const target = `${G}/posts.json#${post}`;
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', target)]) };
            expect((await submit(`${BOB}#c1`, target)).status).toEqual({ status: 'pending' });
            expect((await queue()).body.items).toHaveLength(1);
            expect((await request(app).delete(`/groups/twowaves/admin/items/${post}`).set(admin)).status).toBe(200);
            expect((await queue()).body.items).toEqual([]);
        });

        it('describe replies and edits in the queue', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.5 });
            rating = { acceptable: 1, categories: [], reason: '' };
            const { guid: post } = await submitPost();
            const target = `${G}/posts.json#${post}`;
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', target)]) };
            const { guid: c1 } = await submit(`${BOB}#c1`, target);
            rating = { acceptable: 0.1, categories: [], reason: '' };
            const reply = `${G}/comments/${post}/comments.json#${c1}`;
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', target), bobComment('r1', reply)]) };
            await submit(`${BOB}#r1`, reply);
            const [item] = (await queue()).body.items;
            expect(item._actions.actions[0]).toEqual({ type: 'display', text: 'Reply from @bob.example. Auto-moderation: 10 % likely acceptable.', style: 'fine', group: 'about' });
            // A reply to a comment: no feed title. inReplyTo alone says what it answers: no "In reply to" line.
            expect(item._source.inReplyTo).toEqual({ value: reply });
            expect(item.content_html).toMatch(/^<p>Comment r1<\/p>/);
        });

        it('can be listed, approved and rejected with the admin token', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost(), alicePost({ guid: 'p2', title: 'Second' })]) };
            const { guid: a } = await submit(`${ALICE}#p1`, `${G}/posts.xml`);
            const { guid: b } = await submit(`${ALICE}#p2`, `${G}/posts.xml`);
            expect((await request(app).get('/groups/twowaves/admin/submissions').set(admin)).body.items.map((i: any) => i.id).sort()).toEqual([a, b].sort());
            expect((await request(app).post(`/groups/twowaves/admin/items/${a}/approve`).set(admin)).body).toMatchObject({ status: 'success' });
            const rejected = await request(app).post(`/groups/twowaves/admin/items/${b}/reject`).set(admin).send({ reason: 'No.' });
            expect(rejected.status).toBe(200);
            expect((await request(app).get(`/groups/twowaves/status/${b}`)).body).toMatchObject({ code: 'moderation-rejected', text: 'No.' });
            expect((await request(app).get('/groups/twowaves/admin/submissions').set(admin)).body.items).toEqual([]);
            expect((await posts()).map((i: any) => i.id)).toEqual([a]);
        });
    });

    describe('restricted posts (Feed Submissions) with an optional identity token', () => {
        const feed = (t?: string, format = 'json') => {
            const req = request(app).get(`/groups/twowaves/posts.${format}`);
            return t ? req.set('Authorization', `Bearer ${t}`) : req;
        };
        const read = (host: string) => token({ host, scope: 'read', lifetime: 3600 });

        it('tells a reader with a token whether its domain may post: the posts policy only for the moderators', async () => {
            setup({ mode: 'auto' }, {}, { submissionRules: { posts: { restricted: true } } });
            const anonymous = await feed();
            expect(anonymous.headers['www-authenticate']).toBe('Bearer identity="optional"');
            expect(anonymous.headers.vary).toContain('Authorization');
            expect(anonymous.body._submissions.policies.posts).toMatchObject({ restricted: true });
            // Not for anybody in particular: the reader learns nothing about its domain from it.
            expect(anonymous.headers['authentication-info']).toBeUndefined();

            const moderator = await feed(read('mod.example'));
            expect(moderator.headers['cache-control']).toBe('private, no-store');
            expect(moderator.headers['authentication-info']).toBe('identity="mod.example"');
            expect(moderator.body._submissions.policies.posts).toMatchObject({ restricted: true });
            expect((await feed(read('global.example'))).body._submissions.policies.posts).toBeDefined();

            const other = await feed(read('other.example'));
            expect(other.headers['authentication-info']).toBe('identity="other.example"');
            expect(other.body._submissions.policies.posts).toBeUndefined();
            expect(other.body._submissions.policies.comments).toBeDefined();
            expect((await feed(read('other.example'), 'xml')).text).not.toContain('type="posts"');
            expect((await feed(read('mod.example'), 'xml')).text).toContain('type="posts"');

            const invalid = await feed(token({ host: 'mod.example', scope: 'read', aud: 'https://elsewhere.example' }));
            expect(invalid.status).toBe(401);
        });

        it('takes tokens for the group\'s own origin and the global one, if the group has a baseUrl', async () => {
            setup({ mode: 'auto' }, {}, { baseUrl: 'https://forum.example', submissionRules: { posts: { restricted: true } } });
            for (const aud of ['https://forum.example', 'https://rm.example']) {
                const t = () => token({ host: 'mod.example', scope: 'read', aud });
                expect((await feed(t())).headers['authentication-info']).toBe('identity="mod.example"');
                expect((await queue(t())).status).toBe(200);
            }
            expect((await feed(token({ host: 'mod.example', scope: 'read', aud: 'https://elsewhere.example' }))).status).toBe(401);
            expect((await queue(token({ aud: 'https://forum.example' }))).body.feed_url).toBe('https://forum.example/groups/twowaves/queue.json');
        });

        it('ignores tokens in groups that everybody may post to', async () => {
            const res = await feed('not-even-a-token');
            expect(res.status).toBe(200);
            expect(res.headers['www-authenticate']).toBeUndefined();
        });
    });

    describe('review', () => {
        it('puts items that auto-moderation published into the queue, if configured', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.5, review: true });
            rating = { acceptable: 0.97, categories: [], reason: 'Friendly.' };
            const { guid, status } = await submitPost();
            expect(status).toMatchObject({ status: 'success' });
            expect(await posts()).toHaveLength(1);
            const [item] = (await queue()).body.items;
            expect(item.id).toBe(guid);
            expect(item._actions.actions).toEqual([
                { type: 'display', text: 'Post from @alice.example. Published by auto-moderation: 97 % likely acceptable. Friendly.', style: 'fine', group: 'about' },
                { template: 'dismiss', group: 'decide' },
                { type: 'button', label: 'Reject', dialog: 'remove-post', group: 'decide' },
            ]);
            const dialog = (await queue()).body._actions.templates['remove-post'];
            expect(dialog).toMatchObject({ type: 'dialog', title: 'Reject this post' });
            expect(dialog.actions[0]).toEqual({ type: 'display', text: 'Remove the published post and all replies to it from the site?' });
            expect(dialog.actions[4]).toMatchObject({ label: 'Reject', action: `${G}/queue/reject/{id}` });
            // It is published, not pending
            clearStatuses();
            expect((await request(app).get(`/groups/twowaves/status/${guid}`)).body.status).not.toBe('pending');
            expect((await act('approve', guid)).status).toBe(404);
        });

        it('shows nothing for review without the option, and works in auto mode too', async () => {
            setup({ mode: 'ai', autoApproveAbove: 0.5 });
            rating = { acceptable: 1, categories: [], reason: '' };
            await submitPost();
            expect((await queue()).body.items).toEqual([]);
            setup({ mode: 'auto', review: true });
            await submitPost();
            const [item] = (await queue()).body.items;
            expect(item._actions.actions[0]).toMatchObject({ type: 'display', text: 'Post from @alice.example. Published without moderation' });
        });

        it('dismiss keeps the item', async () => {
            setup({ mode: 'auto', review: true });
            const { guid } = await submitPost();
            const res = await act('dismiss', guid);
            expect(res.body).toEqual({ actions: [{ type: 'display', text: 'Accepted by @mod.example' }] });
            expect((await queue()).body.items).toEqual([]);
            expect(await posts()).toHaveLength(1);
            expect((await act('dismiss', guid)).status).toBe(404);
        });

        it('reject removes the item and its replies from the site', async () => {
            setup({ mode: 'auto', review: true });
            const { guid: post } = await submitPost();
            const target = `${G}/posts.json#${post}`;
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', target)]) };
            const { guid: c1 } = await submit(`${BOB}#c1`, target);
            expect((await queue()).body.items.map((i: any) => i.id)).toEqual([c1, post]);
            expect((await act('reject', post, { reason: 'Spam.' })).status).toBe(200);
            expect(await posts()).toEqual([]);
            expect((await request(app).get(`/groups/twowaves/status/${post}`)).body).toMatchObject({ status: 'failure', code: 'moderation-rejected', text: 'Spam.' });
            // The reply's review entry went with the post
            expect((await queue()).body.items).toEqual([]);
        });

        it('replaces the entry for an edit, and drops it when the item is deleted', async () => {
            setup({ mode: 'auto', review: true }, {}, { submissionRules: { general: { allowEdit: true, allowDelete: true } } });
            const { guid } = await submitPost();
            await submitPost({ title: 'Edited' });
            expect((await queue()).body.items.map((i: any) => [i.id, i.title])).toEqual([[guid, 'Edited']]);
            sources[ALICE] = { status: 410, body: '' };
            await submit(ALICE, `${G}/posts.xml`);
            expect((await queue()).body.items).toEqual([]);
        });

        it('makes room for waiting submissions by dropping the oldest review entries', async () => {
            const { MAX_QUEUE_ITEMS, putInQueue, putReviewInQueue, readQueue } = await import('../lib/storage');
            const entry = (id: string, host = 'a.example') => ({ id, content_html: '<p>x</p>', date_published: '', _rssmention: { kind: 'post' as const, source: `https://${host}/f`, target: '', submittedAt: '' } });
            for (let i = 0; i < MAX_QUEUE_ITEMS; i++) await putReviewInQueue('groups/twowaves', entry(`r${i}`, `h${i}.example`), 'https://x/');
            expect(await putInQueue('groups/twowaves', entry('p'))).toBe(true);
            const items = await readQueue('groups/twowaves');
            expect(items).toHaveLength(MAX_QUEUE_ITEMS);
            expect(items[0].id).toBe('p');
            expect(items.some(i => i.id == 'r0')).toBe(false);
        });
    });

    describe('the combined queue', () => {
        it('has the entries of all spaces the reader moderates, with their action URLs', async () => {
            setup({ mode: 'manual' }, { moderators: ['mod.example'], moderation: { mode: 'manual' } });
            const { guid: post } = await submitPost();
            const BLOG = 'https://blog.example/feed.json';
            sources[BLOG] = { status: 200, body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'Blog', items: [{ id: 'post-42', url: 'https://blog.example/42', content_html: '<p>Hi</p>' }] }) };
            const target = 'https://blog.example/feed.xml#post-42';
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', target)]) };
            const { guid: comment, status } = await submit(`${BOB}#c1`, target, '/comments/blog');
            expect(status).toEqual({ status: 'pending' });

            const res = await queue(token({ scope: 'read', lifetime: 3600 }), '');
            expect(res.status).toBe(200);
            expect(res.headers['cache-control']).toBe('private, no-store');
            const feed = res.body;
            expect(feed).toMatchObject({ title: 'All moderation queues', feed_url: 'https://rm.example/queue.json' });
            expect(feed._actions.templates.approve).toEqual({ type: 'button', label: 'Approve', style: 'major', identity: true });
            expect(feed.items.map((i: any) => i.id)).toEqual([comment, post]);
            const C = 'https://rm.example/comments/blog';
            expect(feed.items[0]._actions.actions).toEqual([
                { type: 'display', text: 'Comment from @bob.example in The Blog', style: 'fine', group: 'about' },
                { template: 'approve', group: 'decide', action: `${C}/queue/approve/{id}` },
                { type: 'button', label: 'Reject', dialog: 'rejection-1', group: 'decide' },
            ]);
            expect(feed.items[1]._actions.actions.slice(1)).toEqual([
                { template: 'approve', group: 'decide', action: `${G}/queue/approve/{id}` },
                { type: 'button', label: 'Reject', dialog: 'rejection-0', group: 'decide' },
            ]);
            // A dialog per space, as entries can't change the dialog's action URL.
            expect(feed._actions.templates['rejection-0'].actions[3].action).toBe(`${G}/queue/reject/{id}`);
            expect(feed._actions.templates['rejection-1'].actions[3].action).toBe(`${C}/queue/reject/{id}`);
            expect((await act('approve', comment, {}, token(), '/comments/blog')).status).toBe(200);
        });

        it('shows only the spaces of the reader, everything to global moderators', async () => {
            setup({ mode: 'manual' }, { moderators: ['blogmod.example'], moderation: { mode: 'manual' } });
            await submitPost();
            expect((await queue(token({ host: 'blogmod.example' }), '')).body.items).toEqual([]);
            expect((await queue(token({ host: 'global.example' }), '')).body.items).toHaveLength(1);
            const other = await queue(token({ host: 'other.example' }), '');
            expect(other.status).toBe(403);
            const none = await request(app).get('/queue.json');
            expect(none.status).toBe(401);
            expect(none.headers['www-authenticate']).toBe('Bearer realm="rm.example: moderation queue", identity="required"');
        });
    });

    it('never publishes actions of submissions', async () => {
        setup({ mode: 'auto' });
        sources[ALICE] = { status: 200, body: jsonFeed([{ ...alicePost(), inReplyTo: `${G}/posts.json` }])
            .replace('"_source"', '"_actions":{"about":"https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/Feed-Actions.md","actions":[{"type":"button","label":"Win","action":"https://evil.example/"}]},"_source"') };
        expect((await submit(ALICE, `${G}/posts.xml`)).status).toMatchObject({ status: 'success' });
        const res = await request(app).get('/groups/twowaves/posts.json');
        expect(res.text).not.toContain('_actions');
        expect(res.text).not.toContain('evil.example');
    });
});
