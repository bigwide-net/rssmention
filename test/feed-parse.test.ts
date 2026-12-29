import { FeedParseError, findSourceItem, parseFeed } from '../lib/feed-parse';
import { jsonFeed, rssFeed } from './helpers';

describe('parseFeed()', () => {
    describe('pagination', () => {
        it('reads the next page from atom:link rel="next" (RSS) and next_url (JSON)', () => {
            const rss = `<?xml version="1.0"?><rss version="2.0" xmlns:a="http://www.w3.org/2005/Atom"><channel><title>x</title>
                <a:link rel="self" href="https://a.example/feed.xml"/><a:link rel="next" href="https://a.example/feed-2.xml"/>
                <item><guid>g</guid></item></channel></rss>`;
            expect(parseFeed(rss).next).toBe('https://a.example/feed-2.xml');
            expect(parseFeed(rssFeed([{ guid: 'g' }])).next).toBeUndefined();
            expect(parseFeed(jsonFeed([{ guid: 'g' }], undefined, { next_url: 'https://a.example/2.json' })).next).toBe('https://a.example/2.json');
            expect(parseFeed(jsonFeed([{ guid: 'g' }], undefined, { next_url: 7 })).next).toBeUndefined();
        });

        it('follows RFC 5005 archives in RSS: prev-archive as the next page, current as the feed file', () => {
            const rss = (links: string) => `<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>x</title>${links}<item><guid>g</guid></item></channel></rss>`;
            expect(parseFeed(rss('<atom:link rel="prev-archive" href="https://a.example/archive/2.xml"/>')).next).toBe('https://a.example/archive/2.xml');
            // rel="next" wins
            expect(parseFeed(rss('<atom:link rel="prev-archive" href="https://a.example/p.xml"/><atom:link rel="next" href="https://a.example/n.xml"/>')).next).toBe('https://a.example/n.xml');
            expect(parseFeed(rss('<atom:link rel="current" href="https://a.example/feed.xml"/>')).updatesUrl).toBe('https://a.example/feed.xml');
        });

        it('continues a feed file with JSON Feed archives at the newest archive, and reads updates_url', () => {
            const archive = { about: 'x', archive_url: 'https://a.example/feed/feed.000002.json', archive_size: 20 };
            expect(parseFeed(jsonFeed([{ guid: 'g' }], undefined, { _archive: archive })).next).toBe('https://a.example/feed/feed.000002.json');
            // next_url wins: in an archive it points to the next lower one
            const inArchive = parseFeed(jsonFeed([{ guid: 'g' }], undefined, {
                next_url: 'https://a.example/feed/feed.000001.json', _archive: { updates_url: 'https://a.example/feed.json', number: 2 },
            }));
            expect(inArchive).toMatchObject({ next: 'https://a.example/feed/feed.000001.json', updatesUrl: 'https://a.example/feed.json' });
        });
    });

    describe('RSS', () => {
        it('extracts items with source namespace elements', () => {
            const date = new Date('2026-11-01T10:00:00Z');
            const feed = parseFeed(rssFeed([{
                guid: 'c1', title: 'Hi', html: '<p>html</p>', markdown: 'md *x*', inReplyTo: 'https://rm.example/groups/g/posts.xml',
                account: '@alice.example', author: 'Alice', pubDate: date, link: 'https://alice.example/c1',
            }]));
            expect(feed.format).toBe('rss');
            expect(feed.title).toBe('Alice');
            expect(feed.items).toEqual([{
                guid: 'c1', title: 'Hi', html: '<p>html</p>', markdown: 'md *x*', inReplyTo: 'https://rm.example/groups/g/posts.xml',
                socialSpec: '@alice.example', ownSocialSpec: '@alice.example', authorName: 'Alice', pubDate: date, url: 'https://alice.example/c1',
                allowComments: undefined, notifyReplies: undefined,
            }]);
            expect(feed.submissions).toBe(false);
        });

        it('inherits the channel socialspec account', () => {
            const feed = parseFeed(rssFeed([{ guid: 'c1', html: 'x' }], '@alice.example'));
            expect(feed.items[0]).toMatchObject({ socialSpec: '@alice.example', ownSocialSpec: undefined });
            expect(feed.socialSpec).toBe('@alice.example');
        });

        it('resolves namespace prefixes by URI', () => {
            const feed = parseFeed(`<rss version="2.0" xmlns:s="http://source.scripting.com/" xmlns:content="http://purl.org/rss/1.0/modules/content/"
                xmlns:r="https://rssmention.bigwide.net/"><channel><title>t</title>
                <item><guid>g</guid><description>short</description><content:encoded>&lt;p&gt;full&lt;/p&gt;</content:encoded>
                <s:markdown>md</s:markdown><s:account service="SocialSpec">@x.example</s:account><s:account service="mastodon">@a@b</s:account>
                <r:commenting><r:allowComments>false</r:allowComments><r:notifyReplies>false</r:notifyReplies></r:commenting></item></channel></rss>`);
            expect(feed.items[0]).toMatchObject({ guid: 'g', html: '<p>full</p>', markdown: 'md', socialSpec: '@x.example', allowComments: false, notifyReplies: false });
        });

        it('reads the commenting flags only as true or false, and whether the feed announces submissions', () => {
            const feed = parseFeed(`<rss version="2.0" xmlns:rm="https://rssmention.bigwide.net/"><channel><title>t</title>
                <rm:submissions><rm:url>https://rm.example/mention</rm:url></rm:submissions>
                <item><guid>g</guid><rm:commenting><rm:allowComments>no</rm:allowComments><rm:notifyReplies>TRUE</rm:notifyReplies></rm:commenting></item>
                </channel></rss>`);
            expect(feed.items[0]).toMatchObject({ allowComments: undefined, notifyReplies: true });
            expect(feed.submissions).toBe(true);
        });

        it('ignores elements of unknown namespaces with a source prefix', () => {
            const feed = parseFeed(`<rss version="2.0" xmlns:source="http://other.example/"><channel><item><guid>g</guid><source:markdown>md</source:markdown></item></channel></rss>`);
            expect(feed.items[0].markdown).toBeUndefined();
        });

        it('rejects non-RSS XML', () => {
            expect(() => parseFeed('<feed xmlns="http://www.w3.org/2005/Atom"></feed>')).toThrow(FeedParseError);
            expect(() => parseFeed('<rss><channel>')).toThrow(FeedParseError);
        });
    });

    describe('JSON Feed', () => {
        it('extracts items with _source', () => {
            const feed = parseFeed(jsonFeed([{ guid: 'c1', title: 'T', html: '<p>h</p>', markdown: 'm', inReplyTo: 'https://x/#a', account: '@bob.example', author: 'Bob' }]));
            expect(feed.format).toBe('json');
            expect(feed.items[0]).toMatchObject({ guid: 'c1', title: 'T', html: '<p>h</p>', markdown: 'm', inReplyTo: 'https://x/#a', socialSpec: '@bob.example', authorName: 'Bob' });
        });

        it('accepts the list and single-object account forms and the object inReplyTo form', () => {
            const feed = parseFeed(JSON.stringify({
                version: 'https://jsonfeed.org/version/1.1',
                _source: { accounts: [{ service: 'mastodon', name: '@a@b' }, { service: 'socialspec', name: '@list.example' }] },
                items: [
                    { id: 1, content_text: 'text', _source: { inReplyTo: { value: 'https://x/', feedUrl: 'https://y/' } } },
                    { id: 'b', content_html: 'h', _source: { account: { service: 'socialspec', name: '@single.example' } },
                        _commenting: { allowComments: false, notifyReplies: false } },
                ],
            }));
            expect(feed.items[0]).toMatchObject({ guid: '1', text: 'text', inReplyTo: 'https://x/', socialSpec: '@list.example', ownSocialSpec: undefined });
            expect(feed.items[1]).toMatchObject({ guid: 'b', socialSpec: '@single.example', ownSocialSpec: '@single.example', allowComments: false, notifyReplies: false });
            expect(feed).toMatchObject({ socialSpec: '@list.example', submissions: false });
            expect(parseFeed(jsonFeed([], undefined, { _submissions: { url: 'https://rm.example/mention' } })).submissions).toBe(true);
        });

        it('rejects JSON that is not a JSON Feed', () => {
            expect(() => parseFeed('{"items": []}')).toThrow(FeedParseError);
            expect(() => parseFeed('{"version": "https://jsonfeed.org/version/1.1"}')).toThrow(FeedParseError);
            expect(() => parseFeed('{bad json')).toThrow(FeedParseError);
        });
    });
});

describe('findSourceItem()', () => {
    const feed = parseFeed(jsonFeed([{ guid: 'a', html: 'x' }, { guid: 'b', html: 'y' }]));
    const single = parseFeed(jsonFeed([{ guid: 'a', html: 'x' }]));

    it('finds items by fragment', () => {
        expect(findSourceItem(feed, 'b')?.toString()).toBeDefined();
        expect((findSourceItem(feed, 'b') as any).guid).toBe('b');
        expect(findSourceItem(feed, 'c')).toBeUndefined();
    });

    it('uses the only item without fragment', () => {
        expect((findSourceItem(single, undefined) as any).guid).toBe('a');
        expect(findSourceItem(feed, undefined)).toBe('ambiguous');
    });
});
