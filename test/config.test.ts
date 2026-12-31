import { ConfigError, moderatorHost, parseConfig } from '../lib/config';

const minimal = (group: any = {}, top: any = {}) => JSON.stringify({
    baseUrl: 'https://rm.example/',
    ...top,
    groups: { g: { name: 'n', topic: 't', adminToken: 'abcdefghijklmn', ...group } },
});

describe('parseConfig()', () => {
    it('parses the example from the spec (JSON5 with comments)', () => {
        const config = parseConfig(`{
            port: 80,
            baseUrl: 'https://rssmention.twowavesandadot.blog',
            groups: {
                twowaves: { // this is the group id in URLs
                    name: "Two Waves RSS Discussion",
                    topic: "Discussions about RSS",
                    socialSpec: "twowavesandadot.blog",
                    tos: "https://twowavesandadot.blog/discussion/tos.html",
                    adminToken: "abcdefgh12345z",
                    submissionRules: {
                        general: { maxLength: 4000, urlAutoLinking: true, allowStyle: true, allowLinks: true, allowCode: true,
                            allowQuote: false, allowImages: false, allowTables: false, allowLists: false, allowHeadlines: false,
                            requireSocialSpec: true, title: 'allowed' },
                        posts: { title: 'required', maxLength: 8000, allowHeadlines: true, allowLists: true },
                        comments: { title: 'none', commentLimit: 500 },
                    },
                    moderation: { mode: 'ai', model: 'openai/gpt-6-luna', autoApproveAbove: 0.8, criteria: 'No politics.' },
                    moderators: ['@mod.example', 'https://other.example/'],
                },
            },
        }`, {});
        expect(config.port).toBe(80);
        const g = config.groups.twowaves;
        expect(g.posts).toMatchObject({ title: 'required', maxLength: 8000, allowHeadlines: true, allowLists: true, allowQuote: false, requireSocialSpec: true });
        expect(g.posts).not.toHaveProperty('commentLimit');
        expect(g.comments).toMatchObject({ title: 'none', maxLength: 4000, allowHeadlines: false, allowLists: false, commentLimit: 500, maxDepth: 5 });
        expect(g.moderation).toEqual({ mode: 'ai', model: 'openai/gpt-6-luna', fallbackModels: ['deepseek/deepseek-v4.1-flash-1017'], autoApproveAbove: 0.8, criteria: 'No politics.', dailyTokens: 500, review: false, encrypted: false });
        expect(g.moderators).toEqual(['mod.example', 'other.example']);
    });

    it('applies defaults', () => {
        const config = parseConfig(minimal(), {});
        expect(config.baseUrl).toBe('https://rm.example');
        expect(config.port).toBe(3040);
        expect(config.varDir).toBe('./var');
        expect(config.sendMentions).toBe(true);
        expect(config.groups.g.posts).toMatchObject({ allowEdit: false, allowDelete: false, title: 'allowed' });
        expect(config.groups.g.comments).toMatchObject({ commentLimit: 1000, maxDepth: 5 });
        expect(config.groups.g.moderation).toEqual({ mode: 'auto', model: 'openai/gpt-5.4-nano', fallbackModels: ['deepseek/deepseek-v4.1-flash-1017'], autoApproveAbove: 0.9, criteria: '', dailyTokens: 500, review: false, encrypted: false });
        expect(config.groups.g.moderators).toEqual([]);
        expect(config.moderators).toEqual([]);
    });

    it('parses moderators, globally and per space, as hosts', () => {
        const config = parseConfig(minimal({ moderators: ['Tim.Example.com'] }, { moderators: ['@admin.example', 'https://bücher.example/'] }), {});
        expect(config.moderators).toEqual(['admin.example', 'xn--bcher-kva.example']);
        expect(config.groups.g.moderators).toEqual(['tim.example.com']);
        for (const bad of ['', 'localhost', 'https://tim.example.com/path', 'tim@example.com', 42])
            expect(() => parseConfig(minimal({ moderators: [bad] }), {})).toThrow('groups.g.moderators[0] must be a domain');
        expect(() => parseConfig(minimal({}, { moderators: 'tim.example.com' }), {})).toThrow('moderators must be an array');
        expect(moderatorHost('@tim.example.com')).toBe('tim.example.com');
    });

    it('takes booleans or minutes for allowEdit and allowDelete', () => {
        const rules = (general: any) => parseConfig(minimal({ submissionRules: { general } }), {}).groups.g.comments;
        expect(rules({ allowEdit: 15, allowDelete: true })).toMatchObject({ allowEdit: 15, allowDelete: true });
        for (const bad of [-1, 1.5, '15', null])
            expect(() => rules({ allowEdit: bad })).toThrow('allowEdit must be a boolean or a number of minutes');
    });

    it('validates the moderation settings', () => {
        expect(parseConfig(minimal({ moderation: { mode: 'manual' } }), {}).groups.g.moderation.mode).toBe('manual');
        expect(() => parseConfig(minimal({ moderation: { mode: 'llm' } }), {})).toThrow('moderation.mode must be auto, manual or ai');
        expect(() => parseConfig(minimal({ moderation: { mode: 'ai', autoApproveAbove: 10 } }), {})).toThrow('autoApproveAbove must be a probability');
        expect(() => parseConfig(minimal({ moderation: { mode: 'ai', autoApproveBelow: 0.1 } }), {})).toThrow('autoApproveBelow is now autoApproveAbove');
        expect(() => parseConfig(minimal({ moderation: { mode: 'ai', fallbackModels: 'x/y' } }), {})).toThrow('fallbackModels must be an array of model ids');
        expect(parseConfig(minimal({ moderation: { mode: 'ai', fallbackModels: [] } }), {}).groups.g.moderation.fallbackModels).toEqual([]);
        expect(() => parseConfig(minimal({ moderation: { dailyTokens: 0 } }), {})).toThrow('dailyTokens');
        expect(() => parseConfig(minimal({ moderation: { criteria: 'x'.repeat(2001) } }), {})).toThrow('criteria');
        expect(() => parseConfig(minimal({ moderation: { threshold: 0.5 } }), {})).toThrow('unknown key threshold');
        expect(parseConfig(minimal({ moderation: { mode: 'ai', review: true } }), {}).groups.g.moderation.review).toBe(true);
        expect(() => parseConfig(minimal({ moderation: { review: 'yes' } }), {})).toThrow('moderation.review must be a boolean');
        expect(parseConfig(minimal({ moderation: { mode: 'ai', encrypted: true } }), {}).groups.g.moderation.encrypted).toBe(true);
        expect(() => parseConfig(minimal({ moderation: { encrypted: 'yes' } }), {})).toThrow('moderation.encrypted must be a boolean');
    });

    it('takes a baseUrl of its own for a group', () => {
        expect(parseConfig(minimal(), {}).groups.g).not.toHaveProperty('baseUrl');
        expect(parseConfig(minimal({ baseUrl: 'https://forum.example/' }), {}).groups.g.baseUrl).toBe('https://forum.example');
        expect(() => parseConfig(minimal({ baseUrl: 'forum.example' }), {})).toThrow('groups.g.baseUrl must be an absolute http(s) URL');
        expect(() => parseConfig(minimal({ baseUrl: 'https://forum.example/?x' }), {})).toThrow('must not have a query or fragment');
        expect(() => parseConfig(minimal({ baseUrl: 'https://dash.example' }, { dashboard: { url: 'https://dash.example' } }), {})).toThrow('needs a host of its own');
    });

    it('rejects unknown keys in groups and their submissionRules', () => {
        expect(() => parseConfig(minimal({ moderater: ['x.example'] }), {})).toThrow('groups.g: unknown key moderater');
        expect(() => parseConfig(minimal({ submissionRules: { comment: {} } }), {})).toThrow('groups.g.submissionRules: unknown key comment');
    });

    describe('default', () => {
        const withDefault = (defaults: any, groups: any, feedComments?: any) => parseConfig(JSON.stringify({
            baseUrl: 'https://rm.example/', groups: { default: defaults, ...groups }, ...(feedComments ? { feedComments } : {}),
        }), {});

        it('is a template for all groups, not a group', () => {
            const config = withDefault({
                adminToken: 'abcdefghijklmn', topic: 'Default topic', moderators: ['mod.example'],
                moderation: { mode: 'ai', criteria: 'Be nice.' },
                submissionRules: { general: { maxLength: 3000, allowLinks: false }, posts: { title: 'required' } },
            }, {
                a: { name: 'A' },
                b: {
                    name: 'B', topic: 'Own topic', moderators: ['b.example'], moderation: { autoApproveAbove: 0.7 },
                    submissionRules: { general: { allowLinks: true }, posts: false },
                },
            });
            expect(Object.keys(config.groups)).toEqual(['a', 'b']);
            const { a, b } = config.groups;
            expect(a).toMatchObject({ name: 'A', topic: 'Default topic', adminToken: 'abcdefghijklmn', moderators: ['mod.example'], acceptPosts: true });
            expect(a.moderation).toMatchObject({ mode: 'ai', criteria: 'Be nice.', autoApproveAbove: 0.9 });
            expect(a.posts).toMatchObject({ maxLength: 3000, allowLinks: false, title: 'required' });
            // Objects are merged key by key; arrays and other values are replaced
            expect(b).toMatchObject({ topic: 'Own topic', moderators: ['b.example'], acceptPosts: false });
            expect(b.moderation).toMatchObject({ mode: 'ai', criteria: 'Be nice.', autoApproveAbove: 0.7 });
            expect(b.comments).toMatchObject({ maxLength: 3000, allowLinks: true });
        });

        it('applies per section', () => {
            const config = withDefault({ adminToken: 'abcdefghijklmn', topic: 't' }, { a: { name: 'A' } }, {
                default: { adminToken: 'feed-token-123456', submissionRules: { mentions: true } },
                blog: { name: 'Blog', feeds: ['https://blog.example/feed.xml'] },
            });
            expect(config.feedComments.blog).toMatchObject({ adminToken: 'feed-token-123456', acceptMentions: true });
            expect(Object.keys(config.feedComments)).toEqual(['blog']);
        });

        it('is validated with each entry', () => {
            expect(() => withDefault({ topic: 't', adminToken: 'abcdefghijklmn', feeds: [] }, { a: { name: 'A' } })).toThrow('groups.a: unknown key feeds');
            expect(() => withDefault([], { a: { name: 'A' } })).toThrow('groups.default must be an object');
            expect(() => withDefault({ topic: 't' }, { a: { name: 'A' } })).toThrow('groups.a.adminToken');
        });
    });

    it('lets environment variables override', () => {
        const config = parseConfig(minimal(), { RSSMENTION_VAR: '/data', RSSMENTION_PORT: '9000', RSSMENTION_BASE_URL: 'https://other.example' });
        expect(config).toMatchObject({ varDir: '/data', port: 9000, baseUrl: 'https://other.example' });
    });

    it('parses posts: false', () => {
        const g = parseConfig(minimal(), {}).groups.g;
        expect(g).toMatchObject({ type: 'group', path: 'groups/g', acceptPosts: true, acceptComments: true, acceptMentions: false });
        expect(parseConfig(minimal({ submissionRules: { posts: false } }), {}).groups.g).toMatchObject({ acceptPosts: false, comments: { commentLimit: 1000 } });
    });

    it('parses restricted posts, which need the socialspec account', () => {
        const g = parseConfig(minimal({ submissionRules: { general: { requireSocialSpec: false }, posts: { restricted: true } } }), {}).groups.g;
        expect(g.posts).toMatchObject({ restricted: true, requireSocialSpec: true });
        expect(g.comments.restricted).toBeUndefined();
        expect(parseConfig(minimal({ submissionRules: { posts: { restricted: false } } }), {}).groups.g.posts.restricted).toBeUndefined();
        expect(() => parseConfig(minimal({ submissionRules: { comments: { restricted: true } } }), {})).toThrow(/restricted is only allowed in submissionRules.posts/);
        expect(() => parseConfig(minimal({ submissionRules: { posts: { restricted: 'yes' } } }), {})).toThrow(/restricted must be a boolean/);
    });

    describe('feedComments', () => {
        const feedConfig = (feed: any = {}, top: any = {}) => JSON.stringify({
            baseUrl: 'https://rm.example/',
            ...top,
            feedComments: { blog: { name: 'Blog', adminToken: 'abcdefghijklmn', feeds: ['https://blog.example/feed.json'], ...feed } },
        });

        it('applies defaults: comments with socialspec required, no mentions', () => {
            const config = parseConfig(feedConfig(), {});
            expect(config.groups).toEqual({});
            expect(config.feedComments.blog).toMatchObject({
                type: 'feed', id: 'blog', path: 'comments/blog', name: 'Blog', topic: 'Blog', feeds: ['https://blog.example/feed.json'],
                acceptPosts: false, acceptComments: true, acceptMentions: false,
                comments: { title: 'none', requireSocialSpec: true, commentLimit: 1000, maxDepth: 5 },
                moderation: { mode: 'auto' },
            });
        });

        it('enables mentions, disables comments and sets the comment limit', () => {
            const blog = parseConfig(feedConfig({ submissionRules: { comments: false, mentions: true } }), {}).feedComments.blog;
            expect(blog).toMatchObject({ acceptComments: false, acceptMentions: true });
            expect(parseConfig(feedConfig({ submissionRules: { comments: { commentLimit: 50 } } }), {}).feedComments.blog.comments.commentLimit).toBe(50);
            const rules = parseConfig(feedConfig({ submissionRules: { general: { maxLength: 500 }, comments: { requireSocialSpec: false, title: 'allowed' } } }), {}).feedComments.blog;
            expect(rules.comments).toMatchObject({ maxLength: 500, requireSocialSpec: false, title: 'allowed' });
        });

        it('rejects invalid feedComments', () => {
            expect(() => parseConfig(feedConfig({ feeds: [] }), {})).toThrow('feeds');
            expect(() => parseConfig(feedConfig({ feeds: undefined }), {})).toThrow('feeds');
            expect(() => parseConfig(feedConfig({ feeds: ['ftp://x/feed'] }), {})).toThrow('feeds[0]');
            expect(() => parseConfig(feedConfig({ feeds: ['https://x/feed#a'] }), {})).toThrow('without fragment');
            expect(() => parseConfig(feedConfig({ submissionRules: { mentions: 'yes' } }), {})).toThrow('mentions must be a boolean');
            expect(() => parseConfig(feedConfig({ submissionRules: { posts: {} } }), {})).toThrow('unknown key posts');
            expect(() => parseConfig(feedConfig({ submissionRules: { threadLimit: 50 } }), {})).toThrow('unknown key threadLimit');
            expect(() => parseConfig(feedConfig({ submissionRules: { general: { commentLimit: 3 } } }), {})).toThrow('only allowed in submissionRules.comments');
            expect(() => parseConfig(feedConfig({ adminToken: 'short' }), {})).toThrow('adminToken');
            const bad = JSON.stringify({ baseUrl: 'https://x', feedComments: { 'Bad/Id': { name: 'n', adminToken: 'abcdefghijklmn', feeds: ['https://x/f'] } } });
            expect(() => parseConfig(bad, {})).toThrow('feedComments ids');
        });
    });

    it('strips @ from the group socialspec account', () => {
        expect(parseConfig(minimal({ socialSpec: '@x.example' }), {}).groups.g.socialSpec).toBe('x.example');
    });

    it('rejects invalid configs', () => {
        expect(() => parseConfig('{', {})).toThrow(ConfigError);
        expect(() => parseConfig(minimal({}, { baseUrl: 'ftp://x' }), {})).toThrow('baseUrl');
        expect(() => parseConfig(JSON.stringify({ baseUrl: 'https://x', groups: {} }), {})).toThrow('At least one group, feedComments or proxy');
        expect(() => parseConfig(minimal({ adminToken: 'short' }), {})).toThrow('adminToken');
        expect(() => parseConfig(minimal({ name: undefined }), {})).toThrow('name');
        expect(() => parseConfig(minimal({ submissionRules: { general: { allowFoo: true } } }), {})).toThrow('unknown rule allowFoo');
        expect(() => parseConfig(minimal({ submissionRules: { posts: { title: 'maybe' } } }), {})).toThrow('title');
        expect(() => parseConfig(minimal({ submissionRules: { posts: { maxLength: -1 } } }), {})).toThrow('maxLength');
        expect(() => parseConfig(minimal({ submissionRules: { comments: { minLength: 5000 } } }), {})).toThrow('minLength of comments must not exceed maxLength');
        expect(() => parseConfig(minimal({ submissionRules: { general: { maxDepth: 3 } } }), {})).toThrow('maxDepth');
        expect(() => parseConfig(minimal({ submissionRules: { posts: { commentLimit: 3 } } }), {})).toThrow('commentLimit is only allowed in submissionRules.comments');
        expect(() => parseConfig(minimal({}, { sendMentions: 'yes' }), {})).toThrow('sendMentions must be a boolean');
        expect(() => parseConfig(minimal({ submissionRules: { comments: { allowLinks: 'yes' } } }), {})).toThrow('allowLinks');
    });

    it('rejects invalid group ids', () => {
        const text = JSON.stringify({ baseUrl: 'https://x', groups: { 'Bad/Id': { name: 'n', topic: 't', adminToken: 'abcdefghijklmn' } } });
        expect(() => parseConfig(text, {})).toThrow('group ids');
    });
});
