import { archivesOf, archiveUrl, boardLinks, boardNameOf, configOf, rssUrlOf, siteLinks } from '../src/data';

const NS = 'https://bigwide.net/ns/';

describe('boards', () => {
    test('names from rssmention URLs, else the file', () => {
        expect(boardNameOf('https://fb.example/groups/twowaves/posts.json')).toBe('twowaves');
        expect(boardNameOf('https://blog.example/feed/photos.json')).toBe('photos');
        expect(boardNameOf('https://blog.example/news/feed.json')).toBe('news');
        expect(boardNameOf('https://blog.example/feed.json')).toBe('feed');
    });

    test('the RSS version of rssmention posts feeds', () => {
        expect(rssUrlOf('https://fb.example/groups/twowaves/posts.json')).toBe('https://fb.example/groups/twowaves/posts.xml');
        expect(rssUrlOf('https://blog.example/feed.json')).toBeUndefined();
        expect(rssUrlOf('https://fb.example/groups/a/archive/posts.000001.json')).toBeUndefined();
    });

    test('links: JSON feeds on any host, in order, unique names', () => {
        const links = boardLinks({links: [
            {rel: NS + 'feed', type: 'application/feed+json', href: 'https://fb.example/groups/a/posts.json', titles: {default: 'A', de: 'A (de)'}},
            {rel: NS + 'feed', type: 'application/rss+xml', href: 'https://fb.example/groups/a/posts.xml'},
            {rel: NS + 'feed', href: 'https://other.example/groups/a/posts.json'},
            {rel: NS + 'feed', href: 'https://fb.example/groups/a/posts.json#x'},
            {rel: NS + 'webpup-pages', href: 'https://f.example/index.md'},
            {rel: NS + 'feed', href: 'javascript:alert(1)'},
        ]}, 'https://f.example', 'de');
        expect(links).toEqual([
            {name: 'a', url: 'https://fb.example/groups/a/posts.json', title: 'A (de)'},
            {name: 'a-2', url: 'https://other.example/groups/a/posts.json', title: undefined},
        ]);
    });

    test('links: no feeds that visitors can\'t read (Restricted Feeds: restricted, personal, unknown levels)', () => {
        const feed = (name: string, access?: string) =>
            ({rel: NS + 'feed', type: 'application/feed+json', href: `https://fb.example/groups/${name}/posts.json`, ...access && {properties: {[NS + 'access']: access}}});
        const links = boardLinks({links: [feed('a'), feed('b', 'public'), feed('c', 'optional'), feed('d', 'restricted'), feed('e', 'personal'), feed('f', 'secret'),
            {rel: NS + 'feed', type: 'application/feed+json', href: 'https://fb.example/queue.json', properties: {[NS + 'access']: 'restricted'}}]}, 'https://f.example');
        expect(links.map(l => l.name)).toEqual(['a', 'b', 'c']);
    });
});

describe('JSON Feed archives', () => {
    const feed = (a: object) => ({version: 'https://jsonfeed.org/version/1.1', items: [], _archive: a});

    test('with a template', () => {
        const archives = archivesOf(feed({archive_url: 'https://fb.example/groups/g/archive/posts.000004.json',
            archive_template: 'https://fb.example/groups/g/archive/posts.{number}.json', archive_size: 50}), 'https://fb.example/groups/g/posts.json')!;
        expect(archives).toMatchObject({newest: 4, size: 50});
        expect(archiveUrl(archives, 0)).toBe('https://fb.example/groups/g/archive/posts.000000.json');
        expect(archiveUrl(archives, 4)).toBe('https://fb.example/groups/g/archive/posts.000004.json');
        expect(archiveUrl(archives, 5)).toBeUndefined();
    });

    test('without a template: only the newest', () => {
        const archives = archivesOf(feed({archive_url: 'archive/latest.json'}), 'https://fb.example/groups/g/posts.json')!;
        expect(archives).toEqual({newest: 0, newestUrl: 'https://fb.example/groups/g/archive/latest.json', size: 20});
        expect(archiveUrl(archives, 0)).toBe('https://fb.example/groups/g/archive/latest.json');
    });

    test('none', () => expect(archivesOf(feed({next_index: 3}), 'https://fb.example/')).toBeUndefined());
});

test('config', () => {
    expect(configOf(undefined)).toEqual({embeds: 'on', themeSelector: true});
    expect(configOf('{}')).toEqual({embeds: 'on', themeSelector: false});
    expect(configOf('{"embeds": "consent", "theme-selector": true}')).toEqual({embeds: 'consent', themeSelector: true});
});

describe('Site Profiles links', () => {
    const WEB = 'https://bigwide.net/ns/web-link', PROFILE = 'https://bigwide.net/ns/profile-link';

    it('lists web and profile links in their order, each URL and each domain once', () => {
        expect(siteLinks({links: [
            {rel: 'https://bigwide.net/ns/feed', href: 'https://x.example/feed.json'},
            {rel: PROFILE, href: 'https://Project.example/', titles: {default: 'Part of', de: 'Teil von'}},
            {rel: WEB, href: 'https://project.example/', titles: {default: 'Website'}},
            {rel: WEB, href: 'http://shop.example/cart'},
            {rel: PROFILE, href: 'https://project.example'},
            {rel: WEB, href: 'https://project.example/'},
        ]}, 'de')).toEqual([
            {kind: 'profile', url: 'https://project.example/', text: 'project.example', label: 'Teil von'},
            {kind: 'web', url: 'https://project.example/', text: 'Website'},
            {kind: 'web', url: 'http://shop.example/cart', text: 'http://shop.example/cart'},
        ]);
    });

    it('leaves out other schemes, relative URLs and profile links that are not a domain', () => {
        expect(siteLinks({links: [
            {rel: WEB, href: 'javascript:alert(1)'},
            {rel: WEB, href: '/about'},
            {rel: PROFILE, href: 'http://x.example/'},
            {rel: PROFILE, href: 'https://x.example/about'},
            {rel: PROFILE, href: 'https://x.example:8443/'},
        ]})).toEqual([]);
        expect(siteLinks(undefined)).toEqual([]);
    });
});
