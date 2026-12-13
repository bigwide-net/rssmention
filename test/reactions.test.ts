process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import request from 'supertest';
import { XMLParser } from 'fast-xml-parser';
import { createApp } from '../controller';
import { ConfigError } from '../lib/config';
import { graphemes } from '../lib/content';
import { externalPostGuid } from '../lib/ids';
import { processorDeps } from '../lib/processor';
import { whenIdle } from '../lib/queue';
import { classifySubmission, matchReaction, orderedCounts, parseReactions } from '../lib/reactions';
import { clearStatuses } from '../lib/status';
import { deleteCommentTree, readComments, readPostMeta, readReactions, withGroupLock, writePostMeta } from '../lib/storage';
import { BLOG_JSON, BLOG_XML, FeedItemSpec, jsonFeed, rssFeed, testConfig } from './helpers';

const G = 'https://rm.example/groups/twowaves';
const S = 'groups/twowaves';
const ALICE = 'https://alice.example/feed.xml';
const BOB = 'https://bob.example/feed.json';
const CAROL = 'https://carol.example/feed.xml';
const REACTIONS = '👍❤️😂';

describe('reactions (RFC-16)', () => {
    describe('the policy', () => {
        it('splits the policy into grapheme clusters, without whitespace and repeats', () => {
            expect(parseReactions('👍 ❤️😂👨‍👩‍👧 👍🏽❤')).toEqual(['👍', '❤️', '😂', '👨‍👩‍👧']);
            expect(graphemes('👨‍👩‍👧')).toHaveLength(1);
        });

        it('compares reactions without variation selectors and skin tones, and answers with the spelling of the policy', () => {
            const reactions = parseReactions(REACTIONS);
            expect(matchReaction(reactions, '❤')).toBe('❤️');
            expect(matchReaction(reactions, '👍🏿')).toBe('👍');
            expect(matchReaction(reactions, '😮')).toBeUndefined();
        });

        it('orders the counts as the policy, followed by emoji it no longer lists', () => {
            expect(orderedCounts(['😂', '👍'], { '👍': 2, '🎉': 1, '😂': 3 })).toEqual({ '😂': 3, '👍': 2, '🎉': 1 });
            expect(Object.keys(orderedCounts(['😂', '👍'], { '👍': 2, '🎉': 1, '😂': 3 })!)).toEqual(['😂', '👍', '🎉']);
            expect(orderedCounts(['❤️'], { '❤': 1, '❤️': 2 })).toEqual({ '❤️': 3 });
            expect(orderedCounts(['👍'], undefined)).toBeUndefined();
        });

        it('tells reactions, removals and comments apart by their visible text', () => {
            expect(classifySubmission({ guid: 'x', markdown: ' 👍 ' })).toEqual({ type: 'reaction', text: '👍' });
            expect(classifySubmission({ guid: 'x', html: '<p><strong>❤️</strong></p>' })).toEqual({ type: 'reaction', text: '❤️' });
            expect(classifySubmission({ guid: 'x', text: 'k' })).toEqual({ type: 'reaction', text: 'k' });
            expect(classifySubmission({ guid: 'x', text: '' })).toEqual({ type: 'removal' });
            expect(classifySubmission({ guid: 'x' })).toEqual({ type: 'removal' });
            expect(classifySubmission({ guid: 'x', html: '<p><img src="https://x.example/a.png"></p>' })).toEqual({ type: 'removal' });
            expect(classifySubmission({ guid: 'x', title: 'A title', markdown: '👍' })).toEqual({ type: 'reaction', text: '👍' });
            expect(classifySubmission({ guid: 'x', markdown: '👍👍' })).toEqual({ type: 'comment' });
            expect(classifySubmission({ guid: 'x', html: '<p>unclosed' })).toEqual({ type: 'comment' });
        });

        it('is read from submissionRules.reactions, and raises minLength of comments to 2', () => {
            let { config, cleanup } = testConfig({ submissionRules: { reactions: REACTIONS } }, { submissionRules: { reactions: '👍 🎉' } });
            expect(config.groups.twowaves.reactions).toEqual(['👍', '❤️', '😂']);
            expect(config.groups.twowaves.comments.minLength).toBe(2);
            expect(config.groups.twowaves.posts.minLength).toBe(0);
            expect(config.feedComments.blog.reactions).toEqual(['👍', '🎉']);
            cleanup();
            ({ config, cleanup } = testConfig({ submissionRules: { reactions: false, general: { minLength: 5 } } }, { submissionRules: { reactions: ' ' } }));
            expect(config.groups.twowaves.reactions).toBeUndefined();
            expect(config.groups.twowaves.comments.minLength).toBe(5);
            expect(config.feedComments.blog.reactions).toBeUndefined();
            cleanup();
            expect(() => testConfig({ submissionRules: { reactions: ['👍'] } })).toThrow(ConfigError);
            expect(() => testConfig({ submissionRules: { reactions: '😀😁😂🤣😃😄😅😆😉😊😋😎😍😘🥰😗😙🥲😚🙂🤗' } })).toThrow(/at most 20/);
        });
    });

    describe('submissions', () => {
        let cleanup: () => void;
        let app: ReturnType<typeof createApp>;
        let sources: Record<string, { status: number, body: string }>;
        const originalDeps = { ...processorDeps };

        function setup(groupOverrides: any = { submissionRules: { reactions: REACTIONS } }) {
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
            clearStatuses();
            cleanup();
            cleanup = undefined as any;
        });

        const comment = (source: string, target: string) => request(app).post('/groups/twowaves/comment').type('form').send({ source, target });

        async function submit(source: string, target: string) {
            const res = await comment(source, target);
            expect(res.body.message).toBeUndefined();
            expect(res.status).toBe(201);
            await whenIdle();
            return { guid: res.body.guid as string, status: (await request(app).get(`/groups/twowaves/status/${res.body.guid}`)).body };
        }

        async function publishPost(): Promise<string> {
            sources[ALICE] = { status: 200, body: rssFeed([{ guid: 'p1', title: 'Hello', markdown: 'A post', inReplyTo: `${G}/posts.xml`, account: '@alice.example' }]) };
            const { guid, status } = await submit(ALICE, `${G}/posts.xml`);
            expect(status.status).toBe('success');
            return guid;
        }

        // Items in Bob's author feed; each submit sends one of them.
        let bobItems: FeedItemSpec[];
        beforeEach(() => bobItems = []);
        async function bob(guid: string, markdown: string, target: string, overrides: Partial<FeedItemSpec> = {}) {
            bobItems = [...bobItems.filter(i => i.guid != guid), { guid, markdown, inReplyTo: target, account: '@bob.example', author: 'Bob', ...overrides }];
            sources[BOB] = { status: 200, body: jsonFeed(bobItems) };
            return submit(`${BOB}#${guid}`, target);
        }
        async function carol(guid: string, markdown: string, target: string) {
            sources[CAROL] = { status: 200, body: rssFeed([{ guid, markdown, inReplyTo: target, account: '@carol.example' }]) };
            return submit(`${CAROL}#${guid}`, target);
        }

        const posts = async () => (await request(app).get('/groups/twowaves/posts.json')).body;
        const postTarget = (post: string) => `${G}/posts.xml#${post}`;
        const commentTarget = (post: string, guid: string) => `${G}/comments/${post}/comments.json#${guid}`;

        it('announces the reactions in JSON Feed and RSS', async () => {
            expect((await posts())._submissions.policies).toMatchObject({ reactions: REACTIONS, comments: { minLength: 2 } });
            const xml = (await request(app).get('/groups/twowaves/posts.xml')).text;
            expect(xml).toContain(`<rm:policies type="reactions">${REACTIONS}</rm:policies>`);
        });

        it('counts a reaction to a post, without publishing it as a comment', async () => {
            const post = await publishPost();
            const { status } = await bob('r1', '👍', postTarget(post));
            expect(status).toEqual({ status: 'success', reaction: '👍' });
            const [item] = (await posts()).items;
            expect(item._reactions).toEqual({ '👍': 1 });
            expect(item._source.comments).toMatchObject({ count: 0, total: 0 });
            expect(await readComments(S, post)).toEqual([]);
            const xml = (await request(app).get('/groups/twowaves/posts.xml')).text;
            expect(xml).toContain('<rm:reaction emoji="👍" count="1"/>');
            // the account is recorded, but never published
            expect(Object.keys((await readReactions(S, post))[post])).toEqual(['@bob.example']);
            expect(JSON.stringify(await posts())).not.toContain('bob');
        });

        it('keeps one reaction per account: a new one replaces it, an empty one removes it', async () => {
            const post = await publishPost();
            await bob('r1', '👍', postTarget(post));
            await carol('c1', '❤', postTarget(post));
            expect((await posts()).items[0]._reactions).toEqual({ '👍': 1, '❤️': 1 });
            expect((await bob('r2', '😂', postTarget(post))).status).toEqual({ status: 'success', reaction: '😂' });
            expect((await posts()).items[0]._reactions).toEqual({ '❤️': 1, '😂': 1 });
            expect((await bob('r3', '👍🏽', postTarget(post))).status).toEqual({ status: 'success', reaction: '👍' });
            expect((await posts()).items[0]._reactions).toEqual({ '👍': 1, '❤️': 1 });
            expect((await bob('r4', '', postTarget(post))).status).toEqual({ status: 'deleted' });
            expect((await posts()).items[0]._reactions).toEqual({ '❤️': 1 });
            // without a reaction, a removal changes nothing and succeeds
            expect((await bob('r5', '', postTarget(post))).status).toEqual({ status: 'deleted' });
            expect((await carol('c2', '', postTarget(post))).status).toEqual({ status: 'deleted' });
            expect((await posts()).items[0]._reactions).toBeUndefined();
            expect((await readPostMeta(S, post))!.reactions).toBeUndefined();
        });

        it('counts reactions to comments in the comment feed', async () => {
            const post = await publishPost();
            const { guid: c1 } = await bob('c1', 'A real comment', postTarget(post));
            expect((await carol('r1', '😂', commentTarget(post, c1))).status).toEqual({ status: 'success', reaction: '😂' });
            const feed = (await request(app).get(`/groups/twowaves/comments/${post}/comments.json`)).body;
            expect(feed.items).toHaveLength(1);
            expect(feed.items[0]._reactions).toEqual({ '😂': 1 });
            expect(feed._reactions).toBeUndefined();
            expect((await posts()).items[0]._reactions).toBeUndefined();
        });

        it('rejects reactions that the policy does not allow, and those without a socialspec account', async () => {
            setup({ submissionRules: { reactions: REACTIONS, general: { minLength: 0, requireSocialSpec: false } } });
            const post = await publishPost();
            expect((await bob('r1', '😮', postTarget(post))).status).toMatchObject({ status: 'failure', code: 'reaction-not-allowed' });
            expect((await bob('r2', 'k', postTarget(post))).status).toMatchObject({ status: 'failure', code: 'reaction-not-allowed' });
            expect((await bob('r3', '👍', postTarget(post), { account: undefined })).status).toMatchObject({ status: 'failure', code: 'socialspec-missing' });
            expect((await bob('r4', '', postTarget(post), { account: undefined })).status).toMatchObject({ status: 'failure', code: 'socialspec-missing' });
            expect((await bob('r5', '👍', postTarget(post), { account: '@alice.example' })).status).toMatchObject({ status: 'failure', code: 'socialspec-mismatch' });
            expect((await bob('r6', '👍', postTarget(post), { inReplyTo: `${G}/posts.xml#AAAAAAAAAA` })).status).toMatchObject({ status: 'failure', code: 'in-reply-to-mismatch' });
            // comments without an account are still fine
            expect((await bob('c1', 'A comment', postTarget(post), { account: undefined })).status).toMatchObject({ status: 'success', pubUrl: expect.any(String) });
            expect((await posts()).items[0]._reactions).toBeUndefined();
        });

        it('takes no reactions on posts that allow no comments, and keeps their counts', async () => {
            const post = await publishPost();
            await bob('r1', '👍', postTarget(post));
            await withGroupLock(S, async () => writePostMeta(S, { ...(await readPostMeta(S, post))!, allowComments: false }));
            // rejected on acceptance, reactions and removals alike
            const res = await comment(`${CAROL}#c1`, postTarget(post));
            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Comments are disabled for this post');
            expect((await posts()).items[0]._reactions).toEqual({ '👍': 1 });
        });

        it('removes the reaction when its item is deleted, but not for older items of the account', async () => {
            const post = await publishPost();
            const { guid: r1 } = await bob('r1', '👍', postTarget(post));
            const { guid: r2 } = await bob('r2', '😂', postTarget(post));
            expect(r2).not.toBe(r1);
            // r1 is gone, but no longer Bob's reaction
            bobItems = bobItems.filter(i => i.guid != 'r1');
            sources[BOB] = { status: 200, body: jsonFeed(bobItems) };
            const res1 = await submit(`${BOB}#r1`, postTarget(post));
            expect(res1).toEqual({ guid: r1, status: { status: 'deleted' } });
            expect((await posts()).items[0]._reactions).toEqual({ '😂': 1 });
            // the feed of r2 answers 410: r2 set the reaction
            sources[BOB] = { status: 410, body: '' };
            expect(await submit(`${BOB}#r2`, postTarget(post))).toEqual({ guid: r2, status: { status: 'deleted' } });
            expect((await posts()).items[0]._reactions).toBeUndefined();
        });

        it('lets the item that set the reaction be edited into another reaction, or into a comment', async () => {
            const post = await publishPost();
            const { guid } = await bob('r1', '👍', postTarget(post));
            expect(await bob('r1', '❤️', postTarget(post))).toEqual({ guid, status: { status: 'success', reaction: '❤️' } });
            expect((await posts()).items[0]._reactions).toEqual({ '❤️': 1 });
            const edited = await bob('r1', 'Now a comment', postTarget(post));
            expect(edited).toEqual({ guid, status: { status: 'success', pubDate: expect.any(String), pubUrl: expect.stringContaining(guid) } });
            expect((await posts()).items[0]._reactions).toBeUndefined();
            expect((await readComments(S, post)).map(c => c.id)).toEqual([guid]);
        });

        it('keeps a published comment a comment', async () => {
            setup({ submissionRules: { reactions: REACTIONS, comments: { allowEdit: true } } });
            const post = await publishPost();
            const { guid } = await bob('c1', 'A comment', postTarget(post));
            expect((await bob('c1', '👍', postTarget(post))).status).toMatchObject({ status: 'failure', code: 'too-short' });
            expect((await readComments(S, post))[0].id).toBe(guid);
            expect((await posts()).items[0]._reactions).toBeUndefined();
        });

        it('checks maxDepth and commentLimit only for comments', async () => {
            setup({ submissionRules: { reactions: REACTIONS, comments: { maxDepth: 1, commentLimit: 1 } } });
            const post = await publishPost();
            const { guid: c1 } = await bob('c1', 'A comment', postTarget(post));
            expect((await carol('r1', '👍', commentTarget(post, c1))).status).toEqual({ status: 'success', reaction: '👍' });
            expect((await carol('r2', '😂', postTarget(post))).status).toEqual({ status: 'success', reaction: '😂' });
            expect((await carol('c2', 'Too deep', commentTarget(post, c1))).status).toMatchObject({ status: 'failure', code: 'max-depth' });
            expect((await carol('c3', 'Too many', postTarget(post))).status).toMatchObject({ status: 'failure', code: 'comment-limit' });
        });

        it('deletes the reactions of deleted comments', async () => {
            const post = await publishPost();
            const { guid: c1 } = await bob('c1', 'A comment', postTarget(post));
            await carol('r1', '👍', commentTarget(post, c1));
            await carol('r2', '😂', postTarget(post));
            await withGroupLock(S, () => deleteCommentTree(S, c1));
            expect(await readReactions(S, post)).toEqual({ [post]: { '@carol.example': expect.objectContaining({ emoji: '😂' }) } });
            expect((await readPostMeta(S, post))!.reactions).toEqual({ [post]: { '😂': 1 } });
        });

        it('treats one-emoji comments as comments in groups without reactions', async () => {
            setup({});
            const post = await publishPost();
            expect((await posts())._submissions.policies.reactions).toBeUndefined();
            expect((await bob('c1', '👍', postTarget(post))).status).toMatchObject({ status: 'success', pubUrl: expect.any(String) });
            expect((await bob('c2', '', postTarget(post))).status).toMatchObject({ status: 'failure', code: 'empty-content' });
            expect((await posts()).items[0]._reactions).toBeUndefined();
        });
    });

    describe('feedComments', () => {
        const POST = externalPostGuid('blog', 'post-42');
        let cleanup: () => void;
        let app: ReturnType<typeof createApp>;
        let sources: Record<string, { status: number, body: string }>;
        const originalDeps = { ...processorDeps };

        beforeEach(() => {
            ({ cleanup } = testConfig({}, { submissionRules: { comments: false, reactions: '👍🎉' } }));
            app = createApp({ happyServer: false });
            sources = {
                [BLOG_JSON]: { status: 200, body: JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'The Blog', items: [{ id: 'post-42', url: 'https://blog.example/42', content_html: '<p>Hi</p>' }] }) },
            };
            processorDeps.fetchFeed = async (source: string) => {
                const url = new URL(source);
                url.hash = '';
                return sources[url.href] ?? { status: 404, body: '' };
            };
        });

        afterEach(async () => {
            await whenIdle();
            Object.assign(processorDeps, originalDeps);
            clearStatuses();
            cleanup();
        });

        async function submit(guid: string, markdown: string) {
            sources[BOB] = { status: 200, body: jsonFeed([{ guid, markdown, inReplyTo: `${BLOG_XML}#post-42`, account: '@bob.example' }]) };
            const res = await request(app).post('/comments/blog/comment').type('form').send({ source: `${BOB}#${guid}`, target: `${BLOG_XML}#post-42` });
            expect(res.status).toBe(201);
            await whenIdle();
            return (await request(app).get(`/comments/blog/status/${res.body.guid}`)).body;
        }

        it('puts the counts of the post on its comment feed, also without comments', async () => {
            expect(await submit('r1', '🎉')).toEqual({ status: 'success', reaction: '🎉' });
            const feed = (await request(app).get('/comments/blog/post/post-42.json')).body;
            expect(feed._submissions.policies).toEqual({ reactions: '👍🎉' });
            expect(feed._reactions).toEqual({ '🎉': 1 });
            expect(feed.items).toEqual([]);
            const xml = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' }).parse((await request(app).get('/comments/blog/post/post-42.xml')).text);
            expect(xml.rss.channel['rm:reaction']).toEqual({ '@_emoji': '🎉', '@_count': '1' });
            expect((await readPostMeta('comments/blog', POST))!.reactions).toEqual({ [POST]: { '🎉': 1 } });
            // comments are not accepted
            expect(await submit('c1', 'A comment')).toMatchObject({ status: 'failure', code: 'comments-disabled' });
        });
    });
});
