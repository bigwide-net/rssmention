process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import request from 'supertest';
import { XMLParser } from 'fast-xml-parser';
import { createApp } from '../controller';
import { processorDeps } from '../lib/processor';
import { whenIdle } from '../lib/queue';
import { time } from '../lib/server-common';
import { clearStatuses } from '../lib/status';
import { appendToLog, readComments, readLog, readPostMeta, StoredItem, writePostMeta } from '../lib/storage';
import { ADMIN_TOKEN, FeedItemSpec, jsonFeed, rssFeed, testConfig } from './helpers';

const G = 'https://rm.example/groups/twowaves';
const ALICE = 'https://alice.example/feed.xml';
const BOB = 'https://bob.example/feed.json';

describe('rssmention API', () => {
    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let sources: Record<string, { status: number, body: string }>;
    const originalDeps = { ...processorDeps };
    const originalNow = time.now;

    function setup(groupOverrides: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig(groupOverrides));
        app = createApp({ happyServer: false });
    }

    beforeEach(() => {
        setup();
        sources = {};
        processorDeps.fetchFeed = async (source: string) => {
            const url = new URL(source);
            url.hash = '';
            return sources[url.href] ?? { status: 404, body: '' };
        };
    });

    afterEach(async () => {
        await whenIdle();
        Object.assign(processorDeps, originalDeps);
        time.now = originalNow;
        clearStatuses();
        cleanup();
        cleanup = undefined as any;
    });

    const alicePost = (overrides: Partial<FeedItemSpec> = {}): FeedItemSpec => ({
        guid: 'p1', title: 'Hello group', markdown: 'My **first** post', inReplyTo: `${G}/posts.xml`, account: '@alice.example', author: 'Alice', ...overrides,
    });
    const bobComment = (guid: string, inReplyTo: string, overrides: Partial<FeedItemSpec> = {}): FeedItemSpec => ({
        guid, markdown: `Comment ${guid}`, inReplyTo, account: '@bob.example', author: 'Bob', ...overrides,
    });

    const comment = (source: string, target: string) =>
        request(app).post('/groups/twowaves/comment').type('form').send({ source, target });

    async function submit(source: string, target: string) {
        const res = await comment(source, target);
        expect(res.status).toBe(201);
        await whenIdle();
        const status = await request(app).get(`/groups/twowaves/status/${res.body.guid}`);
        return { guid: res.body.guid as string, status: status.body };
    }

    async function publishPost(item: Partial<FeedItemSpec> = {}): Promise<string> {
        sources[ALICE] = { status: 200, body: rssFeed([alicePost(item)]) };
        const { guid, status } = await submit(item.guid ? `${ALICE}#${item.guid}` : ALICE, `${G}/posts.xml`);
        expect(status.status).toBe('success');
        return guid;
    }

    async function publishComment(guid: string, target: string): Promise<string> {
        sources[BOB] = { status: 200, body: jsonFeed([bobComment(guid, target)]) };
        const res = await submit(`${BOB}#${guid}`, target);
        expect(res.status).toMatchObject({ status: 'success' });
        return res.guid;
    }

    const feed = async (path: string) => (await request(app).get(path)).body;

    describe('posting to a group', () => {
        it('accepts a post, returns a status page and publishes it', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost()]) };
            const res = await comment(ALICE, `${G}/posts.xml`);
            expect(res.status).toBe(201);
            const guid = res.body.guid;
            expect(guid).toMatch(/^[0-9A-Za-z]{10}$/);
            expect(res.headers.location).toBe(`${G}/status/${guid}`);
            expect((await request(app).get(`/groups/twowaves/status/${guid}`)).body).toEqual({ status: 'waiting' });

            await whenIdle();
            const status = (await request(app).get(`/groups/twowaves/status/${guid}`)).body;
            expect(status).toEqual({ status: 'success', pubDate: expect.any(String), pubUrl: `${G}/archive/posts.000000.json#${guid}` });

            const posts = await feed('/groups/twowaves/posts.json');
            expect(posts).toMatchObject({
                version: 'https://jsonfeed.org/version/1.1',
                title: 'Two Waves RSS Discussion',
                description: 'Discussions about RSS',
                feed_url: `${G}/posts.json`,
                _submissions: {
                    about: 'https://rssmention.bigwide.net/',
                    url: `${G}/comment`,
                    tos: 'https://twowaves.example/tos.html',
                    policies: { posts: { maxLength: 8000, title: 'required' }, comments: { title: 'none', commentLimit: 1000, maxDepth: 5 } },
                    republish: 'full',
                },
                _source: { accounts: { socialspec: '@twowaves.example' } },
            });
            expect(posts.items).toEqual([{
                id: guid,
                title: 'Hello group',
                content_html: '<p>My <strong>first</strong> post</p>',
                date_published: status.pubDate,
                authors: [{ name: 'Alice' }],
                _source: {
                    about: expect.any(String),
                    markdown: 'My **first** post',
                    accounts: { socialspec: '@alice.example' },
                    comments: { feedUrl: `${G}/comments/${guid}/comments.json`, count: 0, total: 0 },
                },
                _archive: { index: 0 },
                _commenting: { about: 'https://rssmention.bigwide.net/', allowComments: true },
            }]);
            expect(await readLog('groups/twowaves', 'published')).toHaveLength(1);
            expect(await readLog('groups/twowaves', 'failed')).toHaveLength(0);
        });

        it('serves the same content as RSS', async () => {
            const guid = await publishPost();
            const res = await request(app).get('/groups/twowaves/posts.xml');
            expect(res.headers['content-type']).toContain('application/rss+xml');
            expect(res.headers.link).toBe(`<${G}/comment>; rel="webmention", <https://rm.example/websub>; rel="hub", <${G}/posts.xml>; rel="self"`);
            const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false }).parse(res.text);
            const channel = doc.rss.channel;
            expect(channel['rm:submissions']['rm:url']).toBe(`${G}/comment`);
            expect(channel['rm:submissions']['rm:policies'].map((p: any) => p['@_type'])).toEqual(['posts', 'comments']);
            expect(channel['rm:submissions']['rm:policies'][0]['@_maxLength']).toBe('8000');
            expect(channel['rm:submissions']['rm:republish']).toBe('full');
            expect(channel['source:account']['#text']).toBe('@twowaves.example');
            expect(channel.item.guid['#text']).toBe(guid);
            expect(channel.item.title).toBe('Hello group');
            expect(channel.item.description).toBe('<p>My <strong>first</strong> post</p>');
            expect(channel.item['source:markdown']).toBe('My **first** post');
            expect(channel.item['source:comments']).toMatchObject({ '@_count': '0', '@_feedUrl': `${G}/comments/${guid}/comments.xml` });
            expect(channel.item['rm:commenting']['rm:allowComments']).toBe('true');
        });

        it('accepts JSON Feed sources and the JSON group feed as target', async () => {
            sources[BOB] = { status: 200, body: jsonFeed([{ ...alicePost(), account: '@bob.example', inReplyTo: `${G}/posts.json` }]) };
            const { status } = await submit(BOB, `${G}/posts.json`);
            expect(status.status).toBe('success');
        });

        it('honors allowComments=false on the submitted item', async () => {
            sources[BOB] = { status: 200, body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', items: [{ id: 'x', title: 'T', content_html: '<p>x</p>', _commenting: { allowComments: false }, _source: { inReplyTo: `${G}/posts.json`, accounts: { socialspec: '@bob.example' } } }] }) };
            const { guid } = await submit(BOB, `${G}/posts.json`);
            expect((await readPostMeta('groups/twowaves', guid))?.allowComments).toBe(false);
            expect((await comment(`${ALICE}#c`, `${G}/posts.json#${guid}`)).body.message).toBe('Comments are disabled for this post');
        });

        it('writes rule failures to group-failed only', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ title: undefined })]) };
            const { guid, status } = await submit(ALICE, `${G}/posts.xml`);
            expect(status).toEqual({ status: 'failure', code: 'title-required', text: 'Posts require a title' });
            const failed = await readLog('groups/twowaves', 'failed');
            expect(failed[0]).toMatchObject({ id: guid, _rssmention: { failure: { code: 'title-required' } } });
            expect(await readLog('groups/twowaves', 'published')).toHaveLength(0);
        });

        it('requires a socialspec account on the host of the source', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ account: '@mallory.example' })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('socialspec-mismatch');
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ account: undefined })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('socialspec-missing');
        });

        it('does not republish unverified accounts when not required', async () => {
            setup({ submissionRules: { general: { requireSocialSpec: false } } });
            await publishPost({ account: '@mallory.example' });
            const posts = await feed('/groups/twowaves/posts.json');
            expect(posts.items[0]._source.accounts).toBeUndefined();
        });

        it('requires inReplyTo to match the target', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ inReplyTo: 'https://elsewhere.example/feed' })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('in-reply-to-mismatch');
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ inReplyTo: undefined })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('in-reply-to-missing');
        });

        it('validates the content', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ markdown: undefined, html: '<p><span>x</span></p>' })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status).toEqual({ status: 'failure', code: 'forbidden-element', text: 'The element <span> is not allowed' });
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ markdown: 'x'.repeat(8001) })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status).toEqual({ status: 'failure', code: 'too-long', text: 'Post limit of 8000 characters exceeded: 8001 characters in post' });
        });

        it('needs a fragment for multi-item sources', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost(), alicePost({ guid: 'p2', title: 'Second' })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('ambiguous-source');
            const { status } = await submit(`${ALICE}#p2`, `${G}/posts.xml`);
            expect(status.status).toBe('success');
            expect((await feed('/groups/twowaves/posts.json')).items[0].title).toBe('Second');
        });

        it('reports missing items and fetch errors', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost()]) };
            expect((await submit(`${ALICE}#nope`, `${G}/posts.xml`)).status.code).toBe('item-not-found');
            expect((await submit('https://nothing.example/feed', `${G}/posts.xml`)).status).toEqual({ status: 'failure', code: 'fetch-failed', text: 'The source returned HTTP 404' });
            sources[ALICE] = { status: 200, body: 'garbage' };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('invalid-feed');
        });

        it('keeps recent pubDates and replaces old ones', async () => {
            const now = new Date('2026-11-04T12:00:00.000Z');
            time.now = () => now;
            const recent = new Date(now.getTime() - 20 * 60 * 1000);
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ pubDate: recent })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.pubDate).toBe(recent.toISOString());
            sources[BOB] = { status: 200, body: jsonFeed([{ ...alicePost(), account: '@bob.example', pubDate: new Date(now.getTime() - 3600_000) }]) };
            expect((await submit(BOB, `${G}/posts.xml`)).status.pubDate).toBe(now.toISOString());
        });
    });

    describe('synchronous validation', () => {
        it('requires source and target', async () => {
            expect((await request(app).post('/groups/twowaves/comment').type('form').send({ source: ALICE })).status).toBe(400);
            expect((await request(app).post('/groups/twowaves/comment').send({ target: `${G}/posts.xml` })).status).toBe(400);
        });

        it('accepts JSON bodies', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost()]) };
            expect((await request(app).post('/groups/twowaves/comment').send({ source: ALICE, target: `${G}/posts.xml` })).status).toBe(201);
        });

        it('rejects bad sources', async () => {
            expect((await comment('https://10.0.0.1/feed', `${G}/posts.xml`)).body.message).toContain('IP address');
            expect((await comment('file:///etc/passwd', `${G}/posts.xml`)).status).toBe(400);
            expect((await comment('https://rm.example/groups/twowaves/posts.xml', `${G}/posts.xml`)).body.message).toContain('this server');
        });

        it('rejects bad targets', async () => {
            expect((await comment(ALICE, 'https://elsewhere.example/posts.xml')).status).toBe(400);
            expect((await comment(ALICE, `${G}/posts.xml#AAAAAAAAAA`)).body.message).toBe('The target post does not exist');
            expect((await comment(ALICE, `${G}/comments/AAAAAAAAAA/comments.json#AAAAAAAAAA-aaaaa`)).body.message).toBe('The target comment does not exist');
        });

        it('returns 404 for unknown groups', async () => {
            expect((await request(app).post('/groups/nope/comment').type('form').send({ source: ALICE, target: `${G}/posts.xml` })).status).toBe(404);
            expect((await request(app).get('/groups/nope/posts.json')).status).toBe(404);
            expect((await request(app).get('/groups/constructor/posts.json')).status).toBe(404);
        });

        it('rejects a source that is being processed, and accepts a published one again', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost()]) };
            const first = await comment(ALICE, `${G}/posts.xml`);
            expect(first.status).toBe(201);
            expect((await comment(ALICE, `${G}/posts.xml`)).body.message).toBe('This source is already being processed');
            await whenIdle();
            // Without allowEdit, a resubmission may still change notifyReplies; the status page reports the result.
            const again = await comment(ALICE, `${G}/posts.xml`);
            expect(again.status).toBe(201);
            expect(again.body.guid).toBe(first.body.guid);
        });

        it('returns 404 for unknown status pages and 400 for invalid guids', async () => {
            expect((await request(app).get('/groups/twowaves/status/AAAAAAAAAA')).status).toBe(404);
            expect((await request(app).get('/groups/twowaves/status/%01')).status).toBe(400);
        });

        it('rejects source and target with line breaks, control or invisible characters', async () => {
            for (const c of ['\n', '\t', '\u0000', '\u202E', '\u200B']) {
                const res = await comment(`${ALICE}${c}x`, `${G}/posts.xml`);
                expect(res.status).toBe(400);
                expect(res.body.message).toBe('Parameter source contains invalid characters');
                expect((await comment(ALICE, `${G}/posts${c}.xml`)).body.message).toBe('Parameter target contains invalid characters');
            }
        });

        it('stores source and target as normalized ASCII URLs', async () => {
            const source = 'https://alice.example/feed.xml#pü';
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ guid: 'pü' })]) };
            const { status } = await submit(source, `${G}/posts.xml`);
            expect(status.status).toBe('success');
            const [item] = await readLog('groups/twowaves', 'published');
            expect(item._rssmention.source).toBe('https://alice.example/feed.xml#p%C3%BC');
        });
    });

    describe('failed submissions', () => {
        it('keep only a bounded part of content that failed validation', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ markdown: 'x'.repeat(200000), title: 'T'.repeat(5000) })]) };
            const { status } = await submit(ALICE, `${G}/posts.xml`);
            expect(status.code).toBe('title-too-long');
            const [failed] = await readLog('groups/twowaves', 'failed');
            expect(failed.title!.length).toBeLessThanOrEqual(200);
            expect(failed.content_html.length).toBeLessThanOrEqual(10000);
            expect(failed._source!.markdown!.length).toBeLessThanOrEqual(10000);
        });
    });

    describe('comments', () => {
        it('publishes comments to posts and counts them', async () => {
            const post = await publishPost();
            // inReplyTo uses the .xml variant, the target the .json one: equivalent
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${G}/posts.xml#${post}`)]) };
            const res = await comment(`${BOB}#c1`, `${G}/posts.json#${post}`);
            expect(res.status).toBe(201);
            const guid = res.body.guid;
            expect(guid).toMatch(new RegExp(`^${post}-[0-9a-z]{5}$`));
            await whenIdle();
            expect((await request(app).get(`/groups/twowaves/status/${guid}`)).body).toMatchObject({ status: 'success', pubUrl: `${G}/comments/${post}/comments.json#${guid}` });

            const comments = await feed(`/groups/twowaves/comments/${post}/comments.json`);
            expect(comments._submissions.url).toBe(`${G}/comment`);
            expect(comments.title).toBe('Two Waves RSS Discussion: replies to "Hello group"');
            expect(comments.items).toEqual([{
                id: guid,
                content_html: '<p>Comment c1</p>',
                date_published: expect.any(String),
                authors: [{ name: 'Bob' }],
                _source: {
                    about: expect.any(String),
                    markdown: 'Comment c1',
                    accounts: { socialspec: '@bob.example' },
                    // the post's JSON Feed Archives address: its archive plus #guid
                    inReplyTo: { value: `${G}/archive/posts.000000.json#${post}`, feedUrl: `${G}/archive/posts.000000.json`, feedTitle: 'Two Waves RSS Discussion' },
                    comments: { feedUrl: `${G}/comments/${post}/${guid}/comments.json`, count: 0 },
                },
            }]);
            const posts = await feed('/groups/twowaves/posts.json');
            expect(posts.items[0]._source.comments).toMatchObject({ count: 1, total: 1 });
            // comments are not written to the group logs
            expect(await readLog('groups/twowaves', 'published')).toHaveLength(1);
        });

        it('publishes replies to comments', async () => {
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            const r1 = await publishComment('r1', `${G}/comments/${post}/comments.json#${c1}`);
            expect(r1).toMatch(new RegExp(`^${c1}-[0-9a-z]{5}$`));

            const replies = await feed(`/groups/twowaves/comments/${post}/${c1}/comments.json`);
            expect(replies.items.map((i: any) => i.id)).toEqual([r1]);
            // A comment without title gets no feedTitle.
            expect(replies.items[0]._source.inReplyTo).toEqual({ value: `${G}/comments/${post}/comments.json#${c1}`, feedUrl: `${G}/comments/${post}/comments.json` });
            const comments = await feed(`/groups/twowaves/comments/${post}/comments.json`);
            expect(comments.items[0]._source.comments.count).toBe(1);
            expect((await feed('/groups/twowaves/posts.json')).items[0]._source.comments).toMatchObject({ count: 1, total: 2 });

            const xml = await request(app).get(`/groups/twowaves/comments/${post}/${c1}/comments.xml`);
            expect(xml.text).toContain(`<source:inReplyTo feedUrl="${G}/comments/${post}/comments.xml">${G}/comments/${post}/comments.xml#${c1}</source:inReplyTo>`);
            const postXml = await request(app).get(`/groups/twowaves/comments/${post}/comments.xml`);
            expect(postXml.text).toContain(`<source:inReplyTo feedUrl="${G}/archive/posts.000000.xml" feedTitle="Two Waves RSS Discussion">${G}/archive/posts.000000.xml#${post}</source:inReplyTo>`);
        });

        it('republishes comments without an "In reply to" line: inReplyTo alone says what they answer', async () => {
            const post = await publishPost({ link: 'https://alice.example/p1' });
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${G}/posts.json#${post}`, { link: 'https://bob.example/c1' })]) };
            const c1 = (await submit(`${BOB}#c1`, `${G}/posts.json#${post}`)).guid;
            const r1 = await publishComment('r1', `${G}/comments/${post}/comments.json#${c1}`);

            const [c] = (await feed(`/groups/twowaves/comments/${post}/comments.json`)).items;
            expect(c.content_html).toBe('<p>Comment c1</p>');
            const [r] = (await feed(`/groups/twowaves/comments/${post}/${c1}/comments.json`)).items;
            expect(r.id).toBe(r1);
            expect(r.content_html).toBe('<p>Comment r1</p>');
            const xml = (await request(app).get(`/groups/twowaves/comments/${post}/${c1}/comments.xml`)).text;
            expect(xml).toContain('<description>&lt;p&gt;Comment r1&lt;/p&gt;</description>');
            expect(xml).not.toContain('In reply to');
        });

        it('treats a submitted "In reply to" line (the former JSON Feed Source fallback) as ordinary content', async () => {
            const html = `<p class="without-extension-source-inreplyto">In reply to <a href="${G}/posts.xml">G</a></p><p>Hi</p>`;
            const post = await publishPost({ markdown: undefined, html });
            const [p] = (await feed('/groups/twowaves/posts.json')).items;
            expect(p.id).toBe(post);
            expect(p.content_html).toContain('In reply to');
            expect(p.content_html).toContain('<p>Hi</p>');
        });

        it('applies the comment rules', async () => {
            const post = await publishPost();
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${G}/posts.json#${post}`, { title: 'Not allowed' })]) };
            const { guid, status } = await submit(`${BOB}#c1`, `${G}/posts.json#${post}`);
            expect(status.code).toBe('title-not-allowed');
            expect((await readComments('groups/twowaves', post, 'failed'))[0]).toMatchObject({ id: guid, _rssmention: { failure: { code: 'title-not-allowed' } } });
            expect(await readLog('groups/twowaves', 'failed')).toHaveLength(0);
        });

        it('enforces maxDepth', async () => {
            setup({ submissionRules: { comments: { maxDepth: 2 } } });
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            const r1 = await publishComment('r1', `${G}/comments/${post}/comments.json#${c1}`);
            const res = await comment(`${BOB}#x`, `${G}/comments/${post}/${c1}/comments.json#${r1}`);
            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Comments can be nested at most 2 levels deep');
        });

        it('limits the comments per post, on all levels', async () => {
            setup({ submissionRules: { comments: { commentLimit: 3 } } });
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            await publishComment('r1', `${G}/comments/${post}/comments.json#${c1}`);
            await publishComment('r2', `${G}/comments/${post}/comments.json#${c1}`);
            expect((await comment(`${BOB}#c2`, `${G}/posts.json#${post}`)).body.message).toBe('The post has reached its limit of 3 comments');
            expect((await comment(`${BOB}#r3`, `${G}/comments/${post}/comments.json#${c1}`)).body.message).toBe('The post has reached its limit of 3 comments');
        });

        it('re-checks limits when publishing', async () => {
            setup({ submissionRules: { comments: { commentLimit: 2 } } });
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            const target = `${G}/comments/${post}/comments.json#${c1}`;
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('r1', target), bobComment('r2', target)]) };
            const a = await comment(`${BOB}#r1`, target);
            const b = await comment(`${BOB}#r2`, target);
            expect([a.status, b.status]).toEqual([201, 201]);
            await whenIdle();
            expect((await request(app).get(`/groups/twowaves/status/${b.body.guid}`)).body.code).toBe('comment-limit');
        });

        it('returns 404 for comment feeds of unknown posts', async () => {
            expect((await request(app).get('/groups/twowaves/comments/AAAAAAAAAA/comments.json')).status).toBe(404);
            expect((await request(app).get('/groups/twowaves/comments/bad/comments.json')).status).toBe(400);
        });
    });

    describe('edits and deletes', () => {
        it('updates a post when re-sent and allowEdit is set', async () => {
            setup({ submissionRules: { general: { allowEdit: true } } });
            const guid = await publishPost();
            const before = (await feed('/groups/twowaves/posts.json')).items[0];
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ markdown: 'Edited' })]) };
            const res = await submit(ALICE, `${G}/posts.xml`);
            expect(res.guid).toBe(guid);
            expect(res.status).toMatchObject({ status: 'success', pubDate: before.date_published });
            const after = await feed('/groups/twowaves/posts.json');
            expect(after.items).toHaveLength(1);
            expect(after.items[0]).toMatchObject({ id: guid, content_html: '<p>Edited</p>', date_published: before.date_published, date_modified: expect.any(String) });
        });

        it('updates comments and keeps the old version when the edit fails', async () => {
            setup({ submissionRules: { general: { allowEdit: true } } });
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${G}/posts.json#${post}`, { markdown: 'Better' })]) };
            expect((await submit(`${BOB}#c1`, `${G}/posts.json#${post}`)).guid).toBe(c1);
            expect((await feed(`/groups/twowaves/comments/${post}/comments.json`)).items[0].content_html).toBe('<p>Better</p>');

            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${G}/posts.json#${post}`, { markdown: '# Headline' })]) };
            expect((await submit(`${BOB}#c1`, `${G}/posts.json#${post}`)).status.code).toBe('forbidden-element');
            expect((await feed(`/groups/twowaves/comments/${post}/comments.json`)).items[0].content_html).toBe('<p>Better</p>');
            expect((await readPostMeta('groups/twowaves', post))?.total).toBe(1);
        });

        it('rejects edits that change the target', async () => {
            setup({ submissionRules: { general: { allowEdit: true } } });
            const post = await publishPost();
            await publishComment('c1', `${G}/posts.json#${post}`);
            const other = await publishPost({ guid: 'p2' });
            expect((await comment(`${BOB}#c1`, `${G}/posts.json#${other}`)).body.message).toBe('An edited submission must keep its target');
        });

        it('rejects edits when only deletes are allowed', async () => {
            setup({ submissionRules: { general: { allowDelete: true } } });
            await publishPost();
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ markdown: 'Edited' })]) };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('edit-not-allowed');
            expect((await feed('/groups/twowaves/posts.json')).items[0].content_html).toBe('<p>My <strong>first</strong> post</p>');
        });

        it('deletes a post when the source is gone and allowDelete is set', async () => {
            setup({ submissionRules: { general: { allowDelete: true } } });
            const post = await publishPost();
            await publishComment('c1', `${G}/posts.json#${post}`);
            sources[ALICE] = { status: 410, body: '' };
            const res = await submit(ALICE, `${G}/posts.xml`);
            expect(res).toEqual({ guid: post, status: { status: 'deleted' } });
            expect((await feed('/groups/twowaves/posts.json')).items).toEqual([]);
            expect(await readPostMeta('groups/twowaves', post)).toBeUndefined();
        });

        it('does not delete when the source answers 404 or any other error but 410', async () => {
            setup({ submissionRules: { general: { allowDelete: true } } });
            await publishPost();
            for (const status of [404, 403, 500]) {
                sources[ALICE] = { status, body: '' };
                expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('fetch-failed');
                expect((await feed('/groups/twowaves/posts.json')).items).toHaveLength(1);
            }
        });

        it('deletes a comment that disappeared from its feed', async () => {
            setup({ submissionRules: { general: { allowDelete: true } } });
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            const replies = `${G}/comments/${post}/comments.json#${c1}`;
            const r1 = await publishComment('r1', replies);
            const gone = { status: 200, body: jsonFeed([bobComment('other', `${G}/posts.json#${post}`)]) };
            const comments = async () => (await feed(`/groups/twowaves/comments/${post}/comments.json`)).items;
            sources[BOB] = gone;
            expect((await submit(`${BOB}#c1`, `${G}/posts.json#${post}`)).status).toEqual({ status: 'deleted' });

            // A stub keeps the reply. It tells nothing of the comment, and takes no answers.
            const [stub] = await comments();
            expect(stub).toMatchObject({ id: c1, content_html: '<p><em>This comment was deleted.</em></p>', authors: [{ name: '[deleted]' }], _commenting: { allowComments: false } });
            expect(stub._source.accounts ?? stub._source.markdown ?? stub.url ?? stub.title).toBeUndefined();
            expect((await feed(`/groups/twowaves/comments/${post}/${c1}/comments.json`)).items.map((i: any) => i.id)).toEqual([r1]);
            expect((await feed('/groups/twowaves/posts.json')).items[0]._source.comments).toMatchObject({ count: 1, total: 2 });
            expect((await comment(`${BOB}#r2`, replies)).status).toBe(400);

            // Deleting it again is fine, publishing it again isn't.
            expect((await submit(`${BOB}#c1`, `${G}/posts.json#${post}`)).status).toEqual({ status: 'deleted' });
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${G}/posts.json#${post}`)]) };
            expect((await submit(`${BOB}#c1`, `${G}/posts.json#${post}`)).status.code).toBe('edit-not-allowed');

            // With the last reply, the stub goes too.
            sources[BOB] = gone;
            expect((await submit(`${BOB}#r1`, replies)).status).toEqual({ status: 'deleted' });
            expect(await comments()).toEqual([]);
            expect((await feed('/groups/twowaves/posts.json')).items[0]._source.comments).toMatchObject({ count: 0, total: 0 });
        });

        it('allows edits and deletes only for the minutes that the rules give', async () => {
            setup({ submissionRules: { general: { allowEdit: 15, allowDelete: 30 } } });
            const start = Date.now();
            time.now = () => new Date(start);
            const post = await publishPost();
            const target = `${G}/posts.json#${post}`;
            expect((await feed('/groups/twowaves/posts.json'))._submissions.policies.comments).toMatchObject({ allowEdit: 15, allowDelete: 30 });
            await publishComment('c1', target);
            const published = Date.parse((await feed(`/groups/twowaves/comments/${post}/comments.json`)).items[0].date_published);
            const after = async (minutes: number, items: any[]) => {
                time.now = () => new Date(published + minutes * 60_000);
                sources[BOB] = { status: 200, body: jsonFeed(items) };
                return (await submit(`${BOB}#c1`, target)).status;
            };
            expect(await after(15, [bobComment('c1', target, { markdown: 'In time' })])).toMatchObject({ status: 'success' });
            expect(await after(16, [bobComment('c1', target, { markdown: 'Too late' })])).toMatchObject({ code: 'edit-not-allowed', text: expect.stringContaining('too late') });
            expect(await after(31, [bobComment('other', target)])).toMatchObject({ code: 'item-not-found', text: expect.stringContaining('too late') });
            expect((await feed(`/groups/twowaves/comments/${post}/comments.json`)).items[0].content_html).toBe('<p>In time</p>');
            expect(await after(30, [bobComment('other', target)])).toEqual({ status: 'deleted' });
        });

        it('does not delete without allowDelete', async () => {
            setup({ submissionRules: { general: { allowEdit: true } } });
            await publishPost();
            sources[ALICE] = { status: 410, body: '' };
            expect((await submit(ALICE, `${G}/posts.xml`)).status.code).toBe('fetch-failed');
            expect((await feed('/groups/twowaves/posts.json')).items).toHaveLength(1);
        });
    });

    describe('archives', () => {
        it('links and serves archives', async () => {
            for (let i = 0; i < 51; i++) {
                const id = `P${String(i).padStart(9, '0')}`;
                const item: StoredItem = { id, content_html: `<p>${i}</p>`, date_published: '2026-11-01T00:00:00.000Z', _rssmention: { kind: 'post', source: 's', target: 't', submittedAt: '' } };
                const archive = await appendToLog('groups/twowaves', 'published', item);
                await writePostMeta('groups/twowaves', { guid: id, archive, allowComments: true, counts: {}, total: 0 });
            }
            const A = `${G}/archive/posts`;
            const posts = await feed('/groups/twowaves/posts.json');
            expect(posts.items).toHaveLength(50);
            expect(posts.items[0]._archive).toEqual({ index: 50 });
            expect(posts.next_url).toBe(`${A}.000001.json`);
            expect(posts._archive).toEqual({
                about: 'https://github.com/bigwide-net/RFCs/blob/main/Feed-Extensions/JSON-Feed-Archives.md',
                archive_url: `${A}.000001.json`, archive_template: `${A}.{number}.json`, archive_size: 50,
            });

            const newest = await feed('/groups/twowaves/archive/posts.000001.json');
            expect(newest.items.map((i: any) => i._archive.index)).toEqual([50]);
            expect(newest).toMatchObject({ feed_url: `${A}.000001.json`, next_url: `${A}.000000.json`, user_comment: expect.stringContaining('archive') });
            expect(newest._archive).toEqual({ about: expect.any(String), updates_url: `${G}/posts.json`, number: 1, next_index: 51 });
            expect(newest._submissions).toBeUndefined();

            const oldest = await feed('/groups/twowaves/archive/posts.000000.json');
            expect(oldest.items).toHaveLength(50);
            expect(oldest.items.map((i: any) => i._archive.index)).toEqual(Array.from({ length: 50 }, (_, i) => 49 - i));
            expect(oldest.next_url).toBeUndefined();
            expect(oldest._archive).toEqual({ about: expect.any(String), updates_url: `${G}/posts.json`, number: 0 });

            const rss = (await request(app).get('/groups/twowaves/posts.xml')).text;
            expect(rss).toContain(`<atom:link rel="prev-archive" href="${A}.000001.xml"/>`);
            const xml = (await request(app).get('/groups/twowaves/archive/posts.000001.xml')).text;
            expect(xml).toContain('<fh:archive/>');
            expect(xml).toContain(`<atom:link rel="current" href="${G}/posts.xml"/>`);
            expect(xml).toContain(`<atom:link rel="prev-archive" href="${A}.000000.xml"/>`);
            expect(xml).not.toContain('rm:submissions');

            for (const path of ['posts.000009.json', 'posts.1.json', 'posts.0000001.json', 'posts-1.json'])
                expect((await request(app).get(`/groups/twowaves/archive/${path}`)).status).toBe(404);
            // comments on archived posts are possible
            expect((await comment(`${BOB}#c`, `${A}.000000.json#P000000000`)).status).toBe(201);
        });

        it('keeps indexes on edits, and never gives the index of a deleted post again', async () => {
            const p0 = await publishPost({ guid: 'a' });
            const p1 = await publishPost({ guid: 'b' });
            const p2 = await publishPost({ guid: 'c' });
            const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };
            await request(app).put(`/groups/twowaves/admin/items/${p1}`).set(auth).send({ text: 'Edited' });
            await request(app).delete(`/groups/twowaves/admin/items/${p2}`).set(auth);
            const p3 = await publishPost({ guid: 'd' });
            const posts = await feed('/groups/twowaves/posts.json');
            expect(posts.items.map((i: any) => [i.id, i._archive.index])).toEqual([[p3, 3], [p1, 1], [p0, 0]]);
            expect((await feed('/groups/twowaves/archive/posts.000000.json'))._archive.next_index).toBe(4);
        });
    });

    describe('admin', () => {
        const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };

        it('requires the admin token', async () => {
            expect((await request(app).get('/groups/twowaves/admin/published')).status).toBe(401);
            expect((await request(app).get('/groups/twowaves/admin/published').set({ Authorization: 'Bearer wrong' })).status).toBe(401);
            expect((await request(app).get('/groups/twowaves/admin/published').set(auth)).status).toBe(200);
        });

        it('lists the logs including internal data', async () => {
            const guid = await publishPost();
            const res = await request(app).get('/groups/twowaves/admin/published').set(auth);
            expect(res.body).toMatchObject({ archives: [1], items: [{ id: guid, _rssmention: { kind: 'post', source: ALICE } }] });
            expect((await request(app).get('/groups/twowaves/admin/published?archive=1').set(auth)).body.items).toHaveLength(1);
            // the moderation queue
            expect((await request(app).get('/groups/twowaves/admin/submissions').set(auth)).body).toEqual({ items: [] });
            expect((await request(app).get('/groups/twowaves/admin/whatever').set(auth)).status).toBe(404);
        });

        it('gets an item with its metadata', async () => {
            const guid = await publishPost();
            const res = await request(app).get(`/groups/twowaves/admin/items/${guid}`).set(auth);
            expect(res.body).toMatchObject({ item: { id: guid }, post: { guid, allowComments: true, total: 0 }, failedReplies: [] });
            expect((await request(app).get('/groups/twowaves/admin/items/AAAAAAAAAA').set(auth)).status).toBe(404);
            expect((await request(app).get('/groups/twowaves/admin/items/..%2F..').set(auth)).status).toBe(400);
        });

        it('disables and enables commenting', async () => {
            const post = await publishPost();
            const put = (allowComments: any) => request(app).put(`/groups/twowaves/admin/posts/${post}/commenting`).set(auth).send({ allowComments });
            expect((await put(false)).body).toEqual({ guid: post, allowComments: false });
            expect((await feed('/groups/twowaves/posts.json')).items[0]._commenting.allowComments).toBe(false);
            expect((await comment(`${BOB}#c1`, `${G}/posts.json#${post}`)).body.message).toBe('Comments are disabled for this post');
            expect((await put('no')).status).toBe(400);
            await put(true);
            await publishComment('c1', `${G}/posts.json#${post}`);
        });

        it('replaces a comment', async () => {
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            const res = await request(app).put(`/groups/twowaves/admin/items/${c1}`).set(auth).send({ title: 'Removed', text: 'Removed by <admin>' });
            expect(res.status).toBe(200);
            const item = (await feed(`/groups/twowaves/comments/${post}/comments.json`)).items[0];
            expect(item).toMatchObject({ id: c1, title: 'Removed', content_html: '<p>Removed by &lt;admin&gt;</p>', authors: [{ name: 'Admin' }] });
            expect(item._source.markdown).toBeUndefined();
            expect(item._source.accounts).toBeUndefined();
        });

        it('replaces a post', async () => {
            const post = await publishPost();
            await request(app).put(`/groups/twowaves/admin/items/${post}`).set(auth).send({ text: 'Gone' }).expect(200);
            const item = (await feed('/groups/twowaves/posts.json')).items[0];
            expect(item).toMatchObject({ content_html: '<p>Gone</p>', authors: [{ name: 'Admin' }] });
            expect(item.title).toBeUndefined();
            expect((await request(app).put(`/groups/twowaves/admin/items/${post}`).set(auth).send({})).status).toBe(400);
        });

        it('deletes a comment, and leaves a stub if it has replies', async () => {
            const post = await publishPost();
            const c1 = await publishComment('c1', `${G}/posts.json#${post}`);
            const r1 = await publishComment('r1', `${G}/comments/${post}/comments.json#${c1}`);
            const c2 = await publishComment('c2', `${G}/posts.json#${post}`);
            const res = await request(app).delete(`/groups/twowaves/admin/items/${c1}`).set(auth);
            expect(res.body).toEqual({ guid: c1, deleted: 1 });
            expect((await feed(`/groups/twowaves/comments/${post}/comments.json`)).items.map((i: any) => [i.id, i.authors[0].name])).toEqual([[c1, '[deleted]'], [c2, 'Bob']]);
            expect((await request(app).delete(`/groups/twowaves/admin/items/${c1}`).set(auth)).status).toBe(404);
            expect((await request(app).delete(`/groups/twowaves/admin/items/${r1}`).set(auth)).body).toEqual({ guid: r1, deleted: 1 });
            expect((await feed(`/groups/twowaves/comments/${post}/comments.json`)).items.map((i: any) => i.id)).toEqual([c2]);
            expect((await request(app).get(`/groups/twowaves/comments/${post}/${c1}/comments.json`)).status).toBe(404);
            expect((await feed('/groups/twowaves/posts.json')).items[0]._source.comments).toMatchObject({ count: 1, total: 1 });
            expect((await request(app).delete(`/groups/twowaves/admin/items/${c1}`).set(auth)).status).toBe(404);
        });

        it('deletes a post with all comments', async () => {
            const post = await publishPost();
            await publishComment('c1', `${G}/posts.json#${post}`);
            expect((await request(app).delete(`/groups/twowaves/admin/items/${post}`).set(auth)).body).toEqual({ guid: post, deleted: 2 });
            expect((await feed('/groups/twowaves/posts.json')).items).toEqual([]);
        });
    });

    describe('groups without posts', () => {
        it('rejects new posts and does not announce post rules', async () => {
            setup({ submissionRules: { posts: false } });
            sources[ALICE] = { status: 200, body: rssFeed([alicePost()]) };
            expect((await comment(ALICE, `${G}/posts.xml`)).body.message).toBe('This group does not accept new posts');
            const posts = await feed('/groups/twowaves/posts.json');
            expect(posts._submissions.policies).toEqual({ comments: expect.any(Object) });
        });
    });

    describe('groups with a baseUrl of their own', () => {
        const OWN = 'https://forum.example/groups/twowaves';
        beforeEach(() => setup({ baseUrl: 'https://forum.example', submissionRules: { comments: { allowEdit: true } } }));

        it('have all their URLs there', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost({ inReplyTo: `${OWN}/posts.xml` })]) };
            const res = await comment(ALICE, `${OWN}/posts.xml`);
            expect(res.headers.location).toBe(`${OWN}/status/${res.body.guid}`);
            await whenIdle();
            for (const host of ['forum.example', 'rm.example']) {
                const feed = (await request(app).get('/groups/twowaves/posts.json').set('Host', host)).body;
                expect(feed).toMatchObject({ feed_url: `${OWN}/posts.json`, _submissions: { url: `${OWN}/comment` } });
                expect(feed.items[0]._source.comments.feedUrl).toBe(`${OWN}/comments/${res.body.guid}/comments.json`);
            }
            sources[BOB] = { status: 200, body: jsonFeed([]) };
            expect((await comment('https://forum.example/x.json', `${OWN}/posts.xml`)).body.message).toBe('source must not be on this server');
        });

        it('accept their URLs below the global baseUrl too, also for edits', async () => {
            sources[ALICE] = { status: 200, body: rssFeed([alicePost()]) };
            const { guid, status } = await submit(ALICE, `${G}/posts.xml`);
            expect(status.status).toBe('success');
            // The target and inReplyTo may name different ones.
            const old = `${G}/posts.json#${guid}`, own = `${OWN}/posts.json#${guid}`;
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', own)]) };
            expect((await submit(`${BOB}#c1`, old)).status.status).toBe('success');
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', own, { markdown: 'Edited comment' })]) };
            expect((await submit(`${BOB}#c1`, own)).status.status).toBe('success');
            const comments = await readComments('groups/twowaves', guid);
            expect(comments.map(c => c.content_html)).toEqual(['<p>Edited comment</p>']);
            expect((await comment(`${BOB}#c1`, `https://other.example/groups/twowaves/posts.json#${guid}`)).status).toBe(400);
        });
    });

    describe('groups with restricted posts', () => {
        beforeEach(() => setup({ submissionRules: { posts: { restricted: true } }, moderators: ['alice.example'] }));

        it('takes posts from the moderators only, and comments from everybody', async () => {
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('b1', `${G}/posts.json`, { title: 'Mine' })]) };
            const rejected = await comment(BOB, `${G}/posts.json`);
            expect(rejected.status).toBe(400);
            expect(rejected.body.message).toBe('Only some authors can post to Two Waves RSS Discussion');
            const post = await publishPost();
            await publishComment('c1', `${G}/posts.xml#${post}`);
            expect((await feed('/groups/twowaves/posts.json')).items[0]._source.comments).toMatchObject({ count: 1 });
        });

        it('announces the rule in the posts policy, with requireSocialSpec', async () => {
            const posts = await feed('/groups/twowaves/posts.json');
            expect(posts._submissions.policies.posts).toMatchObject({ restricted: true, requireSocialSpec: true });
            expect(posts._submissions.policies.comments.restricted).toBeUndefined();
            const xml = (await request(app).get('/groups/twowaves/posts.xml')).text;
            expect(xml).toMatch(/<rm:policies type="posts" [^>]*requireSocialSpec="true"[^>]*restricted="true"/);
        });
    });
});
