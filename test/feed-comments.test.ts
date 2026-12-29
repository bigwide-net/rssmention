process.env.LIMITS_MAX_PER_IP_PER_MINUTE = '100000';

import request from 'supertest';
import { createApp } from '../controller';
import { processorDeps } from '../lib/processor';
import { whenIdle } from '../lib/queue';
import { clearStats, counts } from '../lib/stats';
import { clearStatuses } from '../lib/status';
import { readComments, readMentions, readPostMeta, SHARE_LIMIT, writePostMeta } from '../lib/storage';
import { externalPostGuid } from '../lib/ids';
import { ADMIN_TOKEN, BLOG_JSON, BLOG_XML, FeedItemSpec, jsonFeed, rssFeed, testConfig } from './helpers';

const C = 'https://rm.example/comments/blog';
const S = 'comments/blog'; // storage path
const BOB = 'https://bob.example/feed.json';
const CAROL = 'https://carol.example/feed.xml';
const POST_URL = 'https://blog.example/2026/11/post-42';
const POST = externalPostGuid('blog', 'post-42');

describe('feedComments', () => {
    let cleanup: () => void;
    let app: ReturnType<typeof createApp>;
    let sources: Record<string, { status: number, body: string }>;
    const originalDeps = { ...processorDeps };

    function setup(feedOverrides: any = {}) {
        cleanup?.();
        ({ cleanup } = testConfig({}, feedOverrides));
        app = createApp({ happyServer: false });
    }

    const blogFeed = (items: any[], extra: Record<string, any> = {}) =>
        JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'The Blog', ...extra, items });
    const blogPost = (overrides: any = {}) => ({ id: 'post-42', url: POST_URL, title: 'Blog post', content_html: '<p>Hello</p>', ...overrides });

    beforeEach(() => {
        setup();
        clearStats();
        sources = { [BLOG_JSON]: { status: 200, body: blogFeed([blogPost()]) } };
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

    const bobComment = (guid: string, inReplyTo: string, overrides: Partial<FeedItemSpec> = {}): FeedItemSpec => ({
        guid, markdown: `Comment ${guid}`, inReplyTo, account: '@bob.example', author: 'Bob', ...overrides,
    });
    // A post in Carol's main feed that mentions the blog post.
    const carolPost = (overrides: Partial<FeedItemSpec> = {}): FeedItemSpec => ({
        guid: 'cp1', title: 'My take on the blog post', link: 'https://carol.example/2026/my-take', author: 'Carol',
        html: `<p>As <a href="${POST_URL}">the blog</a> says, feeds are great.</p>`, ...overrides,
    });

    const send = (endpoint: 'comment' | 'mention', source: string, target: string) =>
        request(app).post(`/comments/blog/${endpoint}`).type('form').send({ source, target });
    const comment = (source: string, target: string) => send('comment', source, target);
    const mention = (source: string, target: string) => send('mention', source, target);

    async function submit(source: string, target: string, endpoint: 'comment' | 'mention' = 'comment') {
        const res = await send(endpoint, source, target);
        expect(res.body.message).toBeUndefined();
        expect(res.status).toBe(201);
        await whenIdle();
        const status = await request(app).get(`/comments/blog/status/${res.body.guid}`);
        return { guid: res.body.guid as string, status: status.body, location: res.headers.location };
    }

    async function publishComment(guid: string, target: string): Promise<string> {
        sources[BOB] = { status: 200, body: jsonFeed([bobComment(guid, target)]) };
        const res = await submit(`${BOB}#${guid}`, target);
        expect(res.status).toMatchObject({ status: 'success' });
        return res.guid;
    }

    async function publishMention(item: Partial<FeedItemSpec> = {}) {
        sources[CAROL] = { status: 200, body: rssFeed([carolPost(item)]) };
        return submit(`${CAROL}#${item.guid ?? 'cp1'}`, `${BLOG_XML}#post-42`, 'mention');
    }

    const feed = async (path: string) => (await request(app).get(path)).body;

    describe('comments', () => {
        it('accepts comments on posts of the feed and serves them by the post guid', async () => {
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${BLOG_XML}#post-42`)]) };
            const { guid, status, location } = await submit(`${BOB}#c1`, `${BLOG_XML}#post-42`);
            expect(guid.startsWith(POST + '-')).toBe(true);
            expect(location).toBe(`${C}/status/${guid}`);
            expect(status).toEqual({ status: 'success', pubDate: expect.any(String), pubUrl: `${C}/post/post-42.json#${guid}` });

            const res = await request(app).get('/comments/blog/post/post-42.json');
            expect(res.headers.link).toBe(`<${C}/comment>; rel="webmention"`);
            expect(res.body).toMatchObject({
                title: 'The Blog: replies to a post',
                feed_url: `${C}/post/post-42.json`,
                _submissions: { url: `${C}/comment`, policies: { comments: { requireSocialSpec: true, title: 'none', commentLimit: 1000 } }, republish: 'full' },
                _source: { accounts: { socialspec: '@blog.example' } },
            });
            expect(res.body._submissions.policies.posts).toBeUndefined();
            expect(res.body._submissions.policies.mentions).toBeUndefined();
            expect(res.body.items).toEqual([{
                id: guid,
                content_html: '<p>Comment c1</p>',
                date_published: status.pubDate,
                authors: [{ name: 'Bob' }],
                _source: {
                    about: expect.any(String),
                    markdown: 'Comment c1',
                    accounts: { socialspec: '@bob.example' },
                    inReplyTo: { value: `${BLOG_JSON}#post-42`, feedUrl: BLOG_JSON, feedTitle: 'The Blog' },
                    comments: { feedUrl: `${C}/comment/${guid}.json`, count: 0 },
                },
            }]);
            expect(await readPostMeta(S, POST)).toMatchObject({ external: 'post-42', externalUrl: POST_URL, archive: 0, total: 1 });
            // the dashboard counts the published comment and the read of the replies feed
            expect(counts(S, 'published')).toEqual({ hour: 1, day: 1 });
            expect(counts(S, 'comments')).toEqual({ hour: 1, day: 1 });

            const xml = (await request(app).get('/comments/blog/post/post-42.xml')).text;
            expect(xml).toContain(`<source:inReplyTo feedUrl="${BLOG_XML}" feedTitle="The Blog">${BLOG_XML}#post-42</source:inReplyTo>`);
            expect(xml).toContain(`<source:comments count="0" feedUrl="${C}/comment/${guid}.xml"/>`);
            // RSS: the same line, at the start of the description; the Markdown has none
            expect(xml).toContain('<description>&lt;p&gt;Comment c1&lt;/p&gt;</description>');
            expect(xml).toContain('<source:markdown>Comment c1</source:markdown>');
        });

        it('accepts replies to comments in both kinds of replies feeds', async () => {
            const c1 = await publishComment('c1', `${BLOG_JSON}#post-42`);
            const c2 = await publishComment('c2', `${C}/post/post-42.json#${c1}`);
            expect(c2.startsWith(c1 + '-')).toBe(true);
            const c3 = await publishComment('c3', `${C}/comment/${c1}.xml#${c2}`);
            expect(c3.startsWith(c2 + '-')).toBe(true);

            const replies = await feed(`/comments/blog/comment/${c1}.json`);
            expect(replies.items.map((i: any) => i.id)).toEqual([c2]);
            expect(replies.items[0]._source.inReplyTo).toEqual({ value: `${C}/post/post-42.json#${c1}`, feedUrl: `${C}/post/post-42.json` });
            expect((await feed(`/comments/blog/comment/${c2}.json`)).items[0]._source.inReplyTo.value).toBe(`${C}/comment/${c1}.json#${c2}`);
            expect((await feed('/comments/blog/post/post-42.json')).items[0]._source.comments.count).toBe(1);

            expect((await comment(`${BOB}#x`, `${C}/comment/${c1}.json#${c3}`)).body.message).toContain('does not reference');
            expect((await comment(`${BOB}#x`, `${C}/post/post-42.json`)).body.message).toContain('#guid');
            expect((await request(app).get(`/comments/blog/comment/${c1}-zzzzz.json`)).status).toBe(404);
        });

        it('treats all configured feed URLs as the same feed', async () => {
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${BLOG_JSON}#post-42`)]) };
            const { status } = await submit(`${BOB}#c1`, `${BLOG_XML}#post-42`);
            expect(status.status).toBe('success');
        });

        it('serves an empty feed before the first comment and 404 for unknown feeds', async () => {
            const res = await request(app).get('/comments/blog/post/post-42.json');
            expect(res.status).toBe(200);
            expect(res.body.items).toEqual([]);
            expect((await request(app).get('/comments/nope/post/post-42.json')).status).toBe(404);
            // foreign guids must be printable ASCII: no control characters that would break the RSS output
            expect((await request(app).get('/comments/blog/post/%01x.xml')).status).toBe(400);
            expect((await request(app).get('/comments/blog/post/p%C3%B6st.json')).status).toBe(400);
            expect((await request(app).get(`/comments/blog/post/${'x'.repeat(513)}.json`)).status).toBe(400);
            expect((await comment(`${BOB}#x`, `${BLOG_JSON}#post%01`)).body.message).toContain('printable ASCII');
            expect((await request(app).get('/groups/blog/posts.json')).status).toBe(404);
            expect((await request(app).get('/comments/blog/post/post-42.html')).status).toBe(404);
        });

        it('handles guids that are URLs', async () => {
            const id = 'https://blog.example/?p=42';
            sources[BLOG_JSON] = { status: 200, body: blogFeed([blogPost({ id })]) };
            const target = `${BLOG_JSON}#${encodeURIComponent(id)}`;
            const guid = await publishComment('c1', target);
            const path = `/comments/blog/post/${encodeURIComponent(id)}.json`;
            const res = await feed(path);
            expect(res.items.map((i: any) => i.id)).toEqual([guid]);
            expect(res.feed_url).toBe(`${C}/post/https:%2F%2Fblog.example%2F%3Fp=42.json`);
            expect(res.items[0]._source.inReplyTo.value).toBe(`${BLOG_JSON}#https://blog.example/?p=42`);
        });

        it('rejects unknown posts, closed posts, unreadable feeds and wrong targets', async () => {
            expect((await comment(`${BOB}#c1`, `${BLOG_XML}#nope`)).body.message).toContain('does not exist');
            expect((await comment(`${BOB}#c1`, BLOG_XML)).body.message).toContain('#guid');
            expect((await comment(`${BOB}#c1`, 'https://rm.example/groups/twowaves/posts.xml')).body.message).toContain('must be a post of');

            sources[BLOG_JSON] = { status: 200, body: blogFeed([blogPost({ _commenting: { allowComments: false } })]) };
            expect((await comment(`${BOB}#c1`, `${BLOG_XML}#post-42`)).body.message).toBe('Comments are disabled for this post');

            // The feeds are tried in order until one can be read
            sources[BLOG_XML] = { status: 500, body: '' };
            sources[BLOG_JSON] = { status: 200, body: blogFeed([blogPost()]) };
            await publishComment('c1', `${BLOG_JSON}#post-42`);
            delete sources[BLOG_JSON];
            expect((await comment(`${BOB}#c3`, `${BLOG_XML}#post-42`)).body.message).toContain('returned HTTP');
        });

        it('applies the comment rules', async () => {
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${BLOG_XML}#post-42`, { account: undefined })]) };
            expect((await submit(`${BOB}#c1`, `${BLOG_XML}#post-42`)).status).toMatchObject({ status: 'failure', code: 'socialspec-missing' });
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c2', `${BLOG_XML}#post-42`, { title: 'A title' })]) };
            const { guid, status } = await submit(`${BOB}#c2`, `${BLOG_XML}#post-42`);
            expect(status).toMatchObject({ status: 'failure', code: 'title-not-allowed' });
            expect((await readComments(S, POST, 'failed')).map(i => i.id)).toContain(guid);
        });

        it('limits the comments per post with commentLimit', async () => {
            setup({ submissionRules: { comments: { commentLimit: 1 } } });
            await publishComment('c1', `${BLOG_XML}#post-42`);
            expect((await comment(`${BOB}#c2`, `${BLOG_XML}#post-42`)).body.message).toBe('The post has reached its limit of 1 comments');
        });

        it('finds posts in archive pages of the feed', async () => {
            const ARCHIVE = 'https://blog.example/archive/feed-1.json';
            sources[BLOG_JSON] = { status: 200, body: blogFeed([{ id: 'new', content_html: '<p>x</p>' }], { next_url: '/archive/feed-1.json' }) };
            sources[ARCHIVE] = { status: 200, body: blogFeed([blogPost()]) };
            await publishComment('c1', `${BLOG_JSON}#post-42`);
            sources[ARCHIVE] = { status: 200, body: blogFeed([blogPost()], { next_url: 'https://other.example/feed.json' }) };
            expect((await comment(`${BOB}#c2`, `${BLOG_JSON}#nope`)).body.message).toContain('could not be found');
        });

        describe('RFC-13 archives', () => {
            const ARCHIVE = 'https://blog.example/feed/feed.000001.json';
            const archive = (items: any[], extra: any = {}) =>
                blogFeed(items, { _archive: { updates_url: BLOG_JSON, number: 1 }, next_url: 'https://blog.example/feed/feed.000000.json', ...extra });

            beforeEach(() => {
                sources[BLOG_JSON] = { status: 200, body: blogFeed([{ id: 'new', content_html: '<p>x</p>' }], { _archive: { archive_url: ARCHIVE } }) };
                sources[ARCHIVE] = { status: 200, body: archive([blogPost()]) };
            });

            it('finds posts in the archives of a feed file, from archive_url on', async () => {
                await publishComment('c1', `${BLOG_JSON}#post-42`);
                expect((await feed('/comments/blog/post/post-42.json')).items).toHaveLength(1);
            });

            it('accepts the address of a post in an archive as target', async () => {
                const target = `${ARCHIVE}#post-42`;
                const guid = await publishComment('c1', target);
                expect(guid.startsWith(POST + '-')).toBe(true);
                expect((await feed('/comments/blog/post/post-42.json')).items[0]._source.inReplyTo.value).toBe(`${BLOG_JSON}#post-42`);
                expect(await readPostMeta(S, POST)).toMatchObject({ external: 'post-42', externalUrl: POST_URL, total: 1 });
            });

            it('rejects archive targets that are not archives of the feed, or lack the post', async () => {
                expect((await comment(`${BOB}#c1`, `${ARCHIVE}#nope`)).body.message).toBe('The target post does not exist in the archive');
                sources[ARCHIVE] = { status: 200, body: archive([blogPost()], { _archive: { updates_url: 'https://blog.example/other.json' } }) };
                expect((await comment(`${BOB}#c1`, `${ARCHIVE}#post-42`)).body.message).toBe(`${ARCHIVE} is not an archive of ${BLOG_XML}`);
                sources[ARCHIVE] = { status: 200, body: blogFeed([blogPost()]) };
                expect((await comment(`${BOB}#c1`, `${ARCHIVE}#post-42`)).body.message).toBe(`${ARCHIVE} is not an archive of ${BLOG_XML}`);
                expect((await comment(`${BOB}#c1`, 'https://elsewhere.example/feed.json#post-42')).body.message).toContain('must be a post of');
                sources[ARCHIVE] = { status: 200, body: archive([blogPost({ _commenting: { allowComments: false } })]) };
                expect((await comment(`${BOB}#c1`, `${ARCHIVE}#post-42`)).body.message).toBe('Comments are disabled for this post');
            });
        });

        describe('RFC 5005 archives in RSS', () => {
            const ARCHIVE = 'https://blog.example/archive/2.xml';
            const rss = (links: string, items: string) => `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>The Blog</title>${links}${items}</channel></rss>`;
            const post = `<item><guid>post-42</guid><link>${POST_URL}</link><description>Hello</description></item>`;

            beforeEach(() => {
                sources[BLOG_JSON] = { status: 404, body: '' };
                sources[BLOG_XML] = { status: 200, body: rss(`<atom:link rel="prev-archive" href="${ARCHIVE}"/>`, '<item><guid>new</guid></item>') };
                sources[ARCHIVE] = { status: 200, body: rss(`<atom:link rel="current" href="${BLOG_XML}"/>`, post) };
            });

            it('finds posts in the archives of the feed, from prev-archive on', async () => {
                await publishComment('c1', `${BLOG_XML}#post-42`);
                expect(await readPostMeta(S, POST)).toMatchObject({ externalUrl: POST_URL, total: 1 });
            });

            it('accepts the address of a post in an archive whose current link names the feed', async () => {
                await publishComment('c1', `${ARCHIVE}#post-42`);
                sources[ARCHIVE] = { status: 200, body: rss('', post) };
                expect((await comment(`${BOB}#c2`, `${ARCHIVE}#post-42`)).body.message).toBe(`${ARCHIVE} is not an archive of ${BLOG_XML}`);
            });
        });

        it('rejects comments when comments are disabled', async () => {
            setup({ submissionRules: { comments: false } });
            expect((await comment(`${BOB}#c1`, `${BLOG_XML}#post-42`)).body.message).toBe('This feed does not accept comments');
            expect((await feed('/comments/blog/submissions.json'))._submissions.policies).toEqual({});
        });
    });

    describe('mentions', () => {
        beforeEach(() => setup({ submissionRules: { comments: false, mentions: true } }));

        it('announces mentions with republish link', async () => {
            const json = await feed('/comments/blog/submissions.json');
            expect(json._submissions).toEqual({
                about: 'https://rssmention.bigwide.net/',
                url: `${C}/comment`,
                encryption: ['A256GCM'],
                policies: { mentions: { url: `${C}/mention`, republish: 'link' } },
                republish: 'full',
            });
            const xml = (await request(app).get('/comments/blog/submissions.xml')).text;
            expect(xml).toContain(`<rm:policies type="mentions" url="${C}/mention" republish="link"/>`);
            expect(xml).not.toContain('type="comments"');
        });

        it('publishes a post that links to the blog post as a link', async () => {
            const { guid, status } = await publishMention();
            expect(guid.startsWith(POST + '-')).toBe(true);
            expect(status).toEqual({ status: 'success', pubDate: expect.any(String), pubUrl: `${C}/post/post-42.json#${guid}`, kind: 'mention' });
            const res = await feed('/comments/blog/post/post-42.json');
            expect(res.items).toEqual([{
                id: guid,
                url: 'https://carol.example/2026/my-take',
                title: 'My take on the blog post',
                content_html: '<p><a href="https://carol.example/2026/my-take">My take on the blog post</a></p>',
                date_published: status.pubDate,
                authors: [{ name: 'Carol' }],
                _source: { about: expect.any(String), inReplyTo: { value: `${BLOG_JSON}#post-42`, feedUrl: BLOG_JSON, feedTitle: 'The Blog' } },
                _mention: { about: 'https://rssmention.bigwide.net/', republish: 'link' },
            }]);
            expect(await readPostMeta(S, POST)).toMatchObject({ mentions: 1, total: 0 });
            const xml = (await request(app).get('/comments/blog/post/post-42.xml')).text;
            expect(xml).toContain('<rm:mention republish="link"/>');
            expect(xml).not.toContain('source:comments');
        });

        it('accepts mentions with inReplyTo or a plain-text URL, and uses the URL as title if there is none', async () => {
            const a = await publishMention({ guid: 'a', html: '<p>Nice.</p>', inReplyTo: `${BLOG_JSON}#post-42`, title: undefined, link: 'https://carol.example/a' });
            expect(a.status.status).toBe('success');
            const b = await publishMention({ guid: 'b', html: undefined, markdown: `See ${POST_URL} for details`, link: 'https://carol.example/b' });
            expect(b.status.status).toBe('success');
            const items = (await feed('/comments/blog/post/post-42.json')).items;
            expect(items.find((i: any) => i.id == a.guid).content_html).toBe('<p><a href="https://carol.example/a">https://carol.example/a</a></p>');
        });

        it('rejects mentions without link, with a foreign link or without reference', async () => {
            expect((await publishMention({ link: undefined })).status).toMatchObject({ status: 'failure', code: 'link-missing' });
            expect((await publishMention({ guid: 'x2', link: 'https://elsewhere.example/post' })).status).toMatchObject({ status: 'failure', code: 'link-mismatch' });
            const { guid, status } = await publishMention({ guid: 'x3', html: '<p>Unrelated</p>' });
            expect(status).toMatchObject({ status: 'failure', code: 'mention-missing' });
            expect((await readMentions(S, POST, 'failed')).map(i => i.id)).toContain(guid);
            expect((await feed('/comments/blog/post/post-42.json')).items).toEqual([]);
        });

        it('does not accept replies to comments, and accepts mentions only at the mention endpoint', async () => {
            const res = await mention(`${CAROL}#cp1`, `${C}/post/post-42.json#${POST}-aaaaa`);
            expect(res.status).toBe(400);
            expect(res.body.message).toBe('Mentions can only refer to posts of the feed');
            expect((await comment(`${CAROL}#cp1`, `${BLOG_XML}#post-42`)).body.message).toBe('This feed does not accept comments');
        });

        it('updates mentions and deletes them when the link or the item is gone', async () => {
            const { guid, status } = await publishMention();
            const edited = await publishMention({ title: 'New title' });
            expect(edited.guid).toBe(guid);
            const items = (await feed('/comments/blog/post/post-42.json')).items;
            expect(items).toHaveLength(1);
            expect(items[0]).toMatchObject({ title: 'New title', date_published: status.pubDate, date_modified: expect.any(String) });

            expect((await publishMention({ html: '<p>No longer linked</p>' })).status).toEqual({ status: 'deleted' });
            expect((await feed('/comments/blog/post/post-42.json')).items).toEqual([]);
            expect(await readPostMeta(S, POST)).toMatchObject({ mentions: 0 });

            await publishMention({ guid: 'cp2' });
            sources[CAROL] = { status: 410, body: '' };
            expect((await submit(`${CAROL}#cp2`, `${BLOG_XML}#post-42`, 'mention')).status).toEqual({ status: 'deleted' });
        });

        it('moderates mentions; admins can approve and delete them', async () => {
            setup({ moderation: { mode: 'manual' }, submissionRules: { comments: false, mentions: true } });
            const { guid, status } = await publishMention();
            expect(status).toEqual({ status: 'pending' });
            expect((await feed('/comments/blog/post/post-42.json')).items).toEqual([]);
            const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };
            const queue = await request(app).get('/comments/blog/admin/submissions').set(auth);
            expect(queue.body.items.map((i: any) => i.id)).toEqual([guid]);

            const approved = await request(app).post(`/comments/blog/admin/items/${guid}/approve`).set(auth);
            expect(approved.body).toMatchObject({ status: 'success', pubUrl: `${C}/post/post-42.json#${guid}` });
            expect((await feed('/comments/blog/post/post-42.json')).items).toHaveLength(1);
            expect((await request(app).put(`/comments/blog/admin/items/${guid}`).set(auth).send({ text: 'x' })).status).toBe(400);

            const deleted = await request(app).delete(`/comments/blog/admin/items/${guid}`).set(auth);
            expect(deleted.body).toEqual({ guid, deleted: 1 });
            expect((await feed('/comments/blog/post/post-42.json')).items).toEqual([]);
        });

        it('lets admins close a post for mentions by its own guid', async () => {
            await publishMention();
            const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };
            const res = await request(app).put('/comments/blog/admin/posts/post-42/commenting').set(auth).send({ allowComments: false });
            expect(res.body).toEqual({ guid: 'post-42', allowComments: false });
            expect((await mention(`${CAROL}#cp2`, `${BLOG_XML}#post-42`)).body.message).toBe('Comments and mentions are disabled for this post');
        });

        it('counts mentions as RFC-17 shares on the comment feed of the post', async () => {
            expect((await feed('/comments/blog/post/post-42.json'))._shares).toBeUndefined();
            const card = `<blockquote class="sharing-card h-cite u-repost-of" cite="${POST_URL}"><p><strong>` +
                `<a class="u-url p-name" href="${POST_URL}" data-feed-href="${BLOG_JSON}#post-42">Blog post</a></strong></p></blockquote><p>Read this.</p>`;
            expect((await publishMention({ html: card })).status.status).toBe('success');
            expect((await feed('/comments/blog/post/post-42.json'))._shares).toEqual({ count: 1 });
            expect((await request(app).get('/comments/blog/post/post-42.xml')).text).toContain('<rm:shares count="1"/>');
        });

        it('stops counting and accepting mentions at the share limit, for good', async () => {
            await publishMention();
            await writePostMeta(S, { ...(await readPostMeta(S, POST))!, mentions: SHARE_LIMIT - 1 });
            expect((await publishMention({ guid: 'cp2', link: 'https://carol.example/2' })).status.status).toBe('success');
            expect(await readPostMeta(S, POST)).toMatchObject({ mentions: SHARE_LIMIT, sharesCapped: true });
            expect((await feed('/comments/blog/post/post-42.json'))._shares).toEqual({ count: SHARE_LIMIT + '+' });
            expect((await request(app).get('/comments/blog/post/post-42.xml')).text).toContain(`<rm:shares count="${SHARE_LIMIT}+"/>`);

            sources[CAROL] = { status: 200, body: rssFeed([carolPost({ guid: 'cp3', link: 'https://carol.example/3' })]) };
            expect((await mention(`${CAROL}#cp3`, `${BLOG_XML}#post-42`)).body.message).toBe(`The post has reached its limit of ${SHARE_LIMIT} mentions`);

            sources[CAROL] = { status: 410, body: '' };
            expect((await submit(`${CAROL}#cp2`, `${BLOG_XML}#post-42`, 'mention')).status).toEqual({ status: 'deleted' });
            expect((await feed('/comments/blog/post/post-42.json'))._shares).toEqual({ count: SHARE_LIMIT + '+' });
            expect((await mention(`${CAROL}#cp4`, `${BLOG_XML}#post-42`)).body.message).toBe(`The post has reached its limit of ${SHARE_LIMIT} mentions`);
        });
    });

    describe('comments and mentions', () => {
        beforeEach(() => setup({ submissionRules: { mentions: true } }));

        it('announces both policies', async () => {
            const json = await feed('/comments/blog/submissions.json');
            expect(json._submissions.policies).toEqual({ comments: expect.objectContaining({ requireSocialSpec: true }), mentions: { url: `${C}/mention`, republish: 'link' } });
        });

        it('publishes comments and mentions by their endpoint, and filters them', async () => {
            const comment = await publishComment('c1', `${BLOG_XML}#post-42`);
            const m = await publishMention({ inReplyTo: `${BLOG_XML}#post-42` });
            expect(m.status).toMatchObject({ status: 'success', kind: 'mention' });

            const all = await feed('/comments/blog/post/post-42.json');
            expect(all.items.map((i: any) => i.id)).toEqual([comment, m.guid]);
            const comments = await feed('/comments/blog/post/post-42.json?show=comments');
            expect(comments.items.map((i: any) => i.id)).toEqual([comment]);
            expect(comments.feed_url).toBe(`${C}/post/post-42.json?show=comments`);
            const mentionsXml = (await request(app).get('/comments/blog/post/post-42.xml?show=mentions')).text;
            expect(mentionsXml).toContain(`<atom:link rel="self" href="${C}/post/post-42.xml?show=mentions"`);
            expect(mentionsXml).not.toContain(`<guid isPermaLink="false">${comment}</guid>`);
            const mentionsJson = await feed('/comments/blog/post/post-42.json?show=mentions');
            expect(mentionsJson.items.map((i: any) => i.id)).toEqual([m.guid]);
            expect(mentionsJson.title).toBe('The Blog: mentions of a post');
            expect((await request(app).get('/comments/blog/post/post-42.json?show=likes')).status).toBe(400);
            expect(await readPostMeta(S, POST)).toMatchObject({ total: 1, mentions: 1 });

            // Replies to mentions are not possible
            expect((await send('comment', `${BOB}#c9`, `${C}/post/post-42.json#${m.guid}`)).body.message).toBe('The target comment does not exist');
        });

        it('rejects a reply sent as comment that is no valid comment, even if it would be a valid mention', async () => {
            // A blog post with inReplyTo, but a title and no socialspec
            sources[CAROL] = { status: 200, body: rssFeed([carolPost({ inReplyTo: `${BLOG_XML}#post-42` })]) };
            expect((await submit(`${CAROL}#cp1`, `${BLOG_XML}#post-42`)).status).toMatchObject({ status: 'failure', code: 'title-not-allowed' });
            expect((await feed('/comments/blog/post/post-42.json')).items).toEqual([]);
            expect((await publishMention({ guid: 'x', html: '<p>Unrelated</p>' })).status).toMatchObject({ status: 'failure', code: 'mention-missing' });
        });

        it('keeps comments and mentions at their endpoint', async () => {
            await publishComment('c1', `${BLOG_XML}#post-42`);
            expect((await mention(`${BOB}#c1`, `${BLOG_XML}#post-42`)).body.message).toBe('This source was submitted as a comment; send it to the comment endpoint');
            await publishMention();
            expect((await comment(`${CAROL}#cp1`, `${BLOG_XML}#post-42`)).body.message).toBe('This source was submitted as a mention; send it to the mention endpoint');
        });

        it('keeps the kind of a comment when it is edited', async () => {
            setup({ submissionRules: { mentions: true, comments: { allowEdit: true } } });
            const guid = await publishComment('c1', `${BLOG_XML}#post-42`);
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('c1', `${BLOG_XML}#post-42`, { title: 'Now with title', link: 'https://bob.example/c1' })]) };
            const res = await submit(`${BOB}#c1`, `${BLOG_XML}#post-42`);
            expect(res.guid).toBe(guid);
            expect(res.status).toMatchObject({ status: 'failure', code: 'title-not-allowed' });
        });

        it('accepts mentions when the comment limit of the post is reached', async () => {
            setup({ submissionRules: { mentions: true, comments: { commentLimit: 1 } } });
            await publishComment('c1', `${BLOG_XML}#post-42`);
            expect((await publishMention()).status).toMatchObject({ status: 'success', kind: 'mention' });
            expect((await comment(`${BOB}#c2`, `${BLOG_XML}#post-42`)).body.message).toBe('The post has reached its limit of 1 comments');
        });
    });

    describe('source pagination', () => {
        it('finds the submitted item on a later page of the source feed', async () => {
            const PAGE2 = 'https://bob.example/feed-2.json';
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('other', `${BLOG_XML}#post-42`)], undefined, { next_url: PAGE2 }) };
            sources[PAGE2] = { status: 200, body: jsonFeed([bobComment('c1', `${BLOG_XML}#post-42`)]) };
            expect((await submit(`${BOB}#c1`, `${BLOG_XML}#post-42`)).status).toMatchObject({ status: 'success' });
        });

        it('does not delete when it gives up before the end of the chain', async () => {
            setup({ submissionRules: { comments: { allowDelete: true } } });
            const guid = await publishComment('c1', `${BLOG_XML}#post-42`);
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('other', `${BLOG_XML}#post-42`)], undefined, { next_url: 'https://bob.example/missing.json' }) };
            expect((await submit(`${BOB}#c1`, `${BLOG_XML}#post-42`)).status).toMatchObject({ status: 'failure', code: 'item-not-found' });
            sources[BOB] = { status: 200, body: jsonFeed([bobComment('other', `${BLOG_XML}#post-42`)]) };
            const res = await submit(`${BOB}#c1`, `${BLOG_XML}#post-42`);
            expect(res.guid).toBe(guid);
            expect(res.status).toEqual({ status: 'deleted' });
        });
    });
});
