process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import request from 'supertest';
import { createApp } from '../controller';
import { clearDiscoveryCache, findHandles, mentionEndpointOf, MENTION_REL, notifyDeps, whenNotified } from '../lib/notify';
import { processorDeps } from '../lib/processor';
import { whenIdle } from '../lib/queue';
import { clearStatuses } from '../lib/status';
import { findComment, findPublishedPost } from '../lib/storage';
import { ADMIN_TOKEN, BLOG_JSON, FeedItemSpec, jsonFeed, rssFeed, testConfig } from './helpers';

describe('findHandles()', () => {
    it('finds handles in the title and the visible text', () => {
        expect(findHandles('Hi @tim.example.com', '<p>Thanks, <a href="https://x.example/">@Alice.Example.org</a>!</p>'))
            .toEqual(['tim.example.com', 'alice.example.org']);
    });

    it('ends a handle at a sentence end, and finds each host once', () => {
        expect(findHandles(undefined, '<p>Ask @tim.example.com. Or @tim.example.com, or (@bob.example)</p>')).toEqual(['tim.example.com', 'bob.example']);
    });

    it('ignores e-mail and fediverse addresses, paths, single labels and numeric top-level labels', () => {
        expect(findHandles(undefined, '<p>tim@tim.example.com @tim@social.example @a.example/path @localhost @host.123 x.@a.example</p>')).toEqual([]);
    });

    it('ignores code, pre and attribute values', () => {
        expect(findHandles(undefined, '<p><code>@a.example</code></p><pre>@b.example</pre><p><a href="https://x/@c.example">link</a></p>')).toEqual([]);
    });

    it('converts internationalized names to ASCII and decodes entities', () => {
        expect(findHandles(undefined, '<p>&#64;bücher.example und @münchen.example</p>')).toEqual(['xn--bcher-kva.example', 'xn--mnchen-3ya.example']);
    });
});

describe('mentionEndpointOf()', () => {
    it('takes the first link with the mention relation, if it is an https URL', () => {
        expect(mentionEndpointOf({ links: [{ rel: 'other', href: 'https://a/' }, { rel: MENTION_REL, href: 'https://in.example/m' }, { rel: MENTION_REL, href: 'https://b/' }] }))
            .toBe('https://in.example/m');
        expect(mentionEndpointOf({ links: [{ rel: MENTION_REL, href: 'http://in.example/m' }] })).toBeUndefined();
        expect(mentionEndpointOf({ links: [{ rel: MENTION_REL, href: 'not a url' }] })).toBeUndefined();
        expect(mentionEndpointOf({ links: 'x' })).toBeUndefined();
        expect(mentionEndpointOf(null)).toBeUndefined();
    });
});

describe('sending mentions', () => {
    const G = 'https://rm.example/groups/twowaves';
    const C = 'https://rm.example/comments/blog';
    const ALICE = 'https://alice.example/feed.xml';
    const BOB = 'https://bob.example/feed.json';
    const endpoint = (host: string) => `https://${host}/mention`;

    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let sources: Record<string, { status: number, body: string }>;
    let sent: { endpoint: string, source: string, target: string }[];
    let endpoints: Record<string, string>;
    let postStatus: number;
    let moderated: number;
    const originalDeps = { ...processorDeps };
    const originalNotifyDeps = { ...notifyDeps };

    function setup(groupOverrides: any = {}, feedOverrides: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig(groupOverrides, feedOverrides, { sendMentions: true }));
        app = createApp({ happyServer: false });
    }

    beforeEach(() => {
        setup();
        sources = {};
        sent = [];
        moderated = 0;
        postStatus = 202;
        endpoints = { 'alice.example': endpoint('alice.example'), 'bob.example': endpoint('bob.example'), 'carol.example': endpoint('carol.example') };
        processorDeps.fetchFeed = async (source: string) => {
            const url = new URL(source);
            url.hash = '';
            return sources[url.href] ?? { status: 404, body: '' };
        };
        processorDeps.rate = async () => {
            moderated++;
            return { acceptable: 1, categories: [], reason: '' };
        };
        notifyDeps.discover = async host => endpoints[host];
        notifyDeps.post = async (endpoint, source, target) => {
            sent.push({ endpoint, source, target });
            return postStatus;
        };
    });

    afterEach(async () => {
        await whenIdle();
        await whenNotified();
        Object.assign(processorDeps, originalDeps);
        Object.assign(notifyDeps, originalNotifyDeps);
        clearDiscoveryCache();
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

    async function submit(path: string, source: string, target: string) {
        const res = await request(app).post(`${path}/comment`).type('form').send({ source, target });
        expect(res.status).toBe(201);
        await whenIdle();
        await whenNotified();
        return { guid: res.body.guid as string, status: (await request(app).get(`${path}/status/${res.body.guid}`)).body };
    }

    async function publishPost(item: Partial<FeedItemSpec> = {}): Promise<string> {
        sources[ALICE] = { status: 200, body: rssFeed([alicePost(item)]) };
        const { guid, status } = await submit('/groups/twowaves', ALICE, `${G}/posts.xml`);
        expect(status.status).toBe('success');
        return guid;
    }

    async function publishComment(spec: FeedItemSpec, target: string, path = '/groups/twowaves', feed?: string): Promise<string> {
        sources[BOB] = { status: 200, body: feed ?? jsonFeed([spec]) };
        const { guid, status } = await submit(path, `${BOB}#${spec.guid}`, target);
        expect(status).toMatchObject({ status: 'success' });
        return guid;
    }

    describe('for sharing cards (Sharing and Linking)', () => {
        const DANA = 'https://dana.example/feed.json';
        const ITEM = `${DANA}#d%201`;
        const card = (kind: string, feedHref?: string, account = '') =>
            `<blockquote class="sharing-card h-cite${kind}"><p>${account ? `<span class="p-author" data-socialspec="${account}">Dana</span>` : ''}</p>` +
            `<p><strong><a class="u-url p-name" href="https://dana.example/d1"${feedHref ? ` data-feed-href="${feedHref}"` : ''}>Dana's post</a></strong></p></blockquote>`;
        const danaFeed = (extra: string) =>
            `{"version":"https://jsonfeed.org/version/1.1","title":"Dana",${extra}"items":[{"id":"d 1","url":"https://dana.example/d1","content_text":"Hi",` +
            `"_source":{"accounts":{"socialspec":"@dana.example"}}}]}`;

        beforeEach(() => setup({ submissionRules: { posts: { allowCards: true } } }));

        it('notifies the mention endpoint of the shared item\'s feed, with the item address as target', async () => {
            sources[DANA] = { status: 200, body: danaFeed('"_mentions":{"url":"https://in.dana.example/m"},') };
            const post = await publishPost({ markdown: undefined, html: `${card(' u-repost-of', ITEM)}<p>Read this, @dana.example!</p>` });
            // One notification per account: the share, not the mention by name.
            expect(sent).toEqual([{ endpoint: 'https://in.dana.example/m', source: `${G}/archive/posts.000000.json#${post}`, target: ITEM }]);
            expect((await findPublishedPost('groups/twowaves', post))?._rssmention.mentioned)
                .toEqual([{ host: 'dana.example', target: ITEM, endpoint: 'https://in.dana.example/m' }]);
        });

        it('notifies the item\'s author without a feed endpoint', async () => {
            endpoints['dana.example'] = endpoint('dana.example');
            sources[DANA] = { status: 200, body: danaFeed('') };
            await publishPost({ markdown: undefined, html: `${card('', ITEM)}<p>A link.</p>` });
            expect(sent.map(s => [s.endpoint, s.target])).toEqual([[endpoint('dana.example'), ITEM]]);
        });

        it('notifies the card\'s account first, also when the feed can\'t be read', async () => {
            await publishPost({ markdown: undefined, html: `${card(' u-quotation-of', ITEM, '@carol.example').replace('<p>', '<div class="e-content"><p>Quoted</p></div><p>')}<p>So true.</p>` });
            expect(sent.map(s => [s.endpoint, s.target])).toEqual([[endpoint('carol.example'), ITEM]]);
        });

        it('takes only strict host names as accounts from the shared feed', async () => {
            sources[DANA] = { status: 200, body: danaFeed('').replace('"@dana.example"', '"@victim.example:8443/x?"') };
            const asked: string[] = [], discover = notifyDeps.discover;
            notifyDeps.discover = async host => (asked.push(host), discover(host));
            await publishPost({ markdown: undefined, html: `${card(' u-repost-of', ITEM)}<p>Read this.</p>` });
            expect([sent, asked]).toEqual([[], []]);
        });

        it('notifies no one for cards without an item address', async () => {
            await publishPost({ markdown: undefined, html: `${card(' u-repost-of', undefined, '@carol.example')}<p>Read this.</p>` });
            expect(sent).toEqual([]);
        });
    });

    describe('in groups', () => {
        it('sends a reply mention to the author of the answered post', async () => {
            const post = await publishPost();
            expect(sent).toEqual([]);
            const c1 = await publishComment(bobComment('c1', `${G}/posts.json#${post}`), `${G}/posts.json#${post}`);
            // The post's JSON Feed Archives address: its archive plus #guid
            const target = `${G}/archive/posts.000000.json#${post}`;
            expect(sent).toEqual([{ endpoint: endpoint('alice.example'), source: `${G}/comments/${post}/comments.json#${c1}`, target }]);
            expect((await findComment('groups/twowaves', c1))?._rssmention.mentioned).toEqual([{ host: 'alice.example', target }]);
        });

        it('sends a reply mention to the author of the answered comment, with the comment as target', async () => {
            const post = await publishPost();
            const c1 = await publishComment(bobComment('c1', `${G}/posts.json#${post}`), `${G}/posts.json#${post}`);
            sent = [];
            const target = `${G}/comments/${post}/comments.json#${c1}`;
            const CAROL = 'https://carol.example/feed.json';
            sources[CAROL] = { status: 200, body: jsonFeed([bobComment('r1', target, { account: '@carol.example', author: 'Carol' })]) };
            const { guid: r1, status } = await submit('/groups/twowaves', `${CAROL}#r1`, target);
            expect(status.status).toBe('success');
            expect(sent).toEqual([{ endpoint: endpoint('bob.example'), source: `${G}/comments/${post}/${c1}/comments.json#${r1}`, target }]);
        });

        it('sends mentions by name for handles, never to the author, and the reply mention only once', async () => {
            const post = await publishPost({ markdown: 'Hi @carol.example and @alice.example' });
            // Alice wrote the post: she is not notified of her own handle
            expect(sent).toEqual([{ endpoint: endpoint('carol.example'), source: `${G}/archive/posts.000000.json#${post}`, target: 'https://carol.example/' }]);
            sent = [];
            await publishComment(bobComment('c1', `${G}/posts.json#${post}`, { markdown: 'Right, @alice.example! cc @carol.example @nobody.example' }), `${G}/posts.json#${post}`);
            expect(sent.map(s => [s.endpoint, s.target])).toEqual([
                [endpoint('alice.example'), `${G}/archive/posts.000000.json#${post}`],
                [endpoint('carol.example'), 'https://carol.example/'],
            ]);
        });

        it('sends no reply mention for an item with notifyReplies: false, but a mention by name', async () => {
            sources[ALICE] = { status: 200, body: jsonFeed([{ ...alicePost(), inReplyTo: `${G}/posts.json` }]).replace('"_source"', '"_commenting":{"notifyReplies":false},"_source"') };
            const { guid: post } = await submit('/groups/twowaves', ALICE, `${G}/posts.xml`);
            expect((await findPublishedPost('groups/twowaves', post))?._rssmention.notifyReplies).toBe(false);
            await publishComment(bobComment('c1', `${G}/posts.json#${post}`), `${G}/posts.json#${post}`);
            expect(sent).toEqual([]);
            await publishComment(bobComment('c2', `${G}/posts.json#${post}`, { markdown: 'What do you think, @alice.example?' }), `${G}/posts.json#${post}`);
            expect(sent.map(s => s.target)).toEqual(['https://alice.example/']);
        });

        it('notifies only domains with a mention endpoint', async () => {
            delete endpoints['alice.example'];
            const post = await publishPost();
            await publishComment(bobComment('c1', `${G}/posts.json#${post}`), `${G}/posts.json#${post}`);
            expect(sent).toEqual([]);
        });

        it('notifies at most 20 accounts per post', async () => {
            const handles = Array.from({ length: 25 }, (_, i) => `@h${i}.example`);
            for (let i = 0; i < 25; i++) endpoints[`h${i}.example`] = endpoint(`h${i}.example`);
            await publishPost({ markdown: handles.join(' ') });
            expect(sent).toHaveLength(20);
        });

        it('notifies at most 20 accounts per item over all its versions', async () => {
            setup({ submissionRules: { general: { allowEdit: true } } });
            for (let i = 0; i < 25; i++) endpoints[`h${i}.example`] = endpoint(`h${i}.example`);
            await publishPost({ markdown: Array.from({ length: 15 }, (_, i) => `@h${i}.example`).join(' ') });
            sent = [];
            await publishPost({ markdown: Array.from({ length: 10 }, (_, i) => `@h${i + 15}.example`).join(' ') });
            expect(sent.map(s => s.target)).toEqual(Array.from({ length: 5 }, (_, i) => `https://h${i + 15}.example/`));
        });

        it('sends each mention once, without retrying after network errors, 5xx or 429', async () => {
            const post = await publishPost();
            const target = `${G}/posts.json#${post}`;
            for (const [i, status] of [0, 503, 429].entries()) {
                postStatus = status;
                sent = [];
                await publishComment(bobComment(`c${i}`, target), target);
                expect(sent).toHaveLength(1);
            }
        });

        it('does not send mentions when sendMentions is off', async () => {
            cleanup();
            ({ cleanup } = testConfig({}, {}, { sendMentions: false }));
            app = createApp({ happyServer: false });
            const post = await publishPost({ markdown: 'Hi @carol.example' });
            await publishComment(bobComment('c1', `${G}/posts.json#${post}`), `${G}/posts.json#${post}`);
            expect(sent).toEqual([]);
        });
    });

    describe('edits and deletes', () => {
        it('notifies only the accounts an edit adds, and no one on deletes', async () => {
            setup({ submissionRules: { general: { allowEdit: true, allowDelete: true } } });
            endpoints['dave.example'] = endpoint('dave.example');
            const post = await publishPost();
            const target = `${G}/posts.json#${post}`;
            const c1 = await publishComment(bobComment('c1', target, { markdown: 'Hi @carol.example' }), target);
            sent = [];
            await publishComment(bobComment('c1', target, { markdown: 'Hi @dave.example' }), target);
            expect(sent.map(s => s.target)).toEqual(['https://dave.example/']);
            expect((await findComment('groups/twowaves', c1))?._rssmention.mentioned?.map(m => m.host)).toEqual(['alice.example', 'carol.example', 'dave.example']);

            // Naming carol again doesn't notify her again
            sent = [];
            await publishComment(bobComment('c1', target, { markdown: 'Hi @carol.example' }), target);
            expect(sent).toEqual([]);

            sources[BOB] = { status: 410, body: '' };
            expect((await submit('/groups/twowaves', `${BOB}#c1`, target)).status).toEqual({ status: 'deleted' });
            expect(sent).toEqual([]);
        });

        it('sends no mentions when the admin deletes a post', async () => {
            const post = await publishPost();
            const target = `${G}/posts.json#${post}`;
            await publishComment(bobComment('c1', target, { markdown: 'Hi @carol.example' }), target);
            sent = [];
            const res = await request(app).delete(`/groups/twowaves/admin/items/${post}`).set('Authorization', `Bearer ${ADMIN_TOKEN}`);
            expect(res.body).toEqual({ guid: post, deleted: 2 });
            expect(sent).toEqual([]);
        });

        it('changes notifyReplies without allowEdit and without moderation, and rejects other changes', async () => {
            setup({ moderation: { mode: 'ai' } });
            const post = await publishPost();
            const target = `${G}/posts.json#${post}`;
            const c1 = await publishComment(bobComment('c1', target), target);
            const muted = jsonFeed([bobComment('c1', target)]).replace('"_source"', '"_commenting":{"notifyReplies":false},"_source"');
            moderated = 0;
            sent = [];
            sources[BOB] = { status: 200, body: muted };
            expect((await submit('/groups/twowaves', `${BOB}#c1`, target)).status).toMatchObject({ status: 'success', pubUrl: `${G}/comments/${post}/comments.json#${c1}` });
            expect(moderated).toBe(0);
            expect(sent).toEqual([]);
            const comments = await request(app).get(`/groups/twowaves/comments/${post}/comments.json`);
            expect(comments.body.items[0]._commenting).toEqual({ about: 'https://rssmention.bigwide.net/', notifyReplies: false });
            const xml = await request(app).get(`/groups/twowaves/comments/${post}/comments.xml`);
            expect(xml.text).toContain('<rm:commenting><rm:notifyReplies>false</rm:notifyReplies></rm:commenting>');

            // Replies to the muted comment notify nobody
            const reply = `${G}/comments/${post}/comments.json#${c1}`;
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('r1', reply, { account: '@bob.example' })]) };
            await submit('/groups/twowaves', `${BOB}#r1`, reply);
            expect(sent).toEqual([]);

            // More than notifyReplies changed: rejected on the status page
            sources[BOB] = { status: 200, body: muted.replace('Comment c1', 'Changed') };
            expect((await submit('/groups/twowaves', `${BOB}#c1`, target)).status).toMatchObject({ status: 'failure', code: 'edit-not-allowed' });
            expect((await findComment('groups/twowaves', c1))?.content_html).toBe('<p>Comment c1</p>');
        });

        it('skips moderation for a resubmission that changes nothing but notifyReplies even with allowEdit', async () => {
            setup({ moderation: { mode: 'ai' }, submissionRules: { general: { allowEdit: true } } });
            const post = await publishPost();
            moderated = 0;
            sources[ALICE] = { status: 200, body: rssFeed([alicePost()]).replace('<rss version="2.0"', '<rss version="2.0" xmlns:rm="https://rssmention.bigwide.net/"')
                .replace('</item>', '<rm:commenting><rm:notifyReplies>false</rm:notifyReplies></rm:commenting></item>') };
            expect((await submit('/groups/twowaves', ALICE, `${G}/posts.xml`)).status).toMatchObject({ status: 'success' });
            expect(moderated).toBe(0);
            const item = (await request(app).get('/groups/twowaves/posts.json')).body.items[0];
            expect(item._commenting).toEqual({ about: 'https://rssmention.bigwide.net/', allowComments: true, notifyReplies: false });
            expect(item.date_modified).toBeUndefined();
            expect(post).toBe(item.id);
        });
    });

    describe('for feeds hosted elsewhere', () => {
        const blogFeed = (items: any[], extra: any = {}) => JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'The Blog', ...extra, items });

        it("notifies the post's own account, else the configured account of a feed with submissions", async () => {
            sources[BLOG_JSON] = { status: 200, body: blogFeed([{ id: 'post-42', content_html: '<p>x</p>', _source: { accounts: { socialspec: '@carol.example' } } }]) };
            const c1 = await publishComment(bobComment('c1', `${BLOG_JSON}#post-42`), `${BLOG_JSON}#post-42`, '/comments/blog');
            expect(sent).toEqual([{ endpoint: endpoint('carol.example'), source: `${C}/post/post-42.json#${c1}`, target: `${BLOG_JSON}#post-42` }]);

            sent = [];
            endpoints['blog.example'] = endpoint('blog.example');
            sources[BLOG_JSON] = { status: 200, body: blogFeed([{ id: 'post-43', content_html: '<p>x</p>' }], { _submissions: { url: `${C}/comment` }, _source: { accounts: { socialspec: '@alice.example' } } }) };
            await publishComment(bobComment('c2', `${BLOG_JSON}#post-43`), `${BLOG_JSON}#post-43`, '/comments/blog');
            // The feed's own account is not used, since the feed announces submissions; the config names blog.example
            expect(sent.map(s => [s.endpoint, s.target])).toEqual([[endpoint('blog.example'), `${BLOG_JSON}#post-43`]]);
        });

        it('sends no reply mention for a post with notifyReplies: false', async () => {
            sources[BLOG_JSON] = { status: 200, body: blogFeed([{ id: 'post-42', content_html: '<p>x</p>', _commenting: { notifyReplies: false }, _source: { accounts: { socialspec: '@carol.example' } } }]) };
            await publishComment(bobComment('c1', `${BLOG_JSON}#post-42`), `${BLOG_JSON}#post-42`, '/comments/blog');
            expect(sent).toEqual([]);
        });
    });
});
