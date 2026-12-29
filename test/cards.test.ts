import { CommentRules, parseConfig } from '../lib/config';
import { processContent, sharingCards } from '../lib/content';
import { parseFeed } from '../lib/feed-parse';

const config = parseConfig(`{baseUrl: 'https://x.org', groups: {g: {name: 'n', topic: 't', adminToken: 'abcdefghijklmn'}}}`);
const rules: CommentRules = { ...config.groups.g.comments, minLength: 0, allowCards: true, allowLinks: false, allowImages: false, allowQuote: false };

const PAGE = 'https://slowweb.example.org/2026/12/rss-moment';
const ITEM = 'https://slowweb.example.org/feed.json#rss-moment';

// The patterns of Sharing and Linking.
const share = `<blockquote class="sharing-card h-cite u-repost-of" cite="${PAGE}">` +
    `<img class="u-photo" src="https://tim.example.com/cards/rss.jpg" alt="" width="1200" height="630">` +
    `<p><a class="p-publication" href="https://slowweb.example.org/" data-feed-href="https://slowweb.example.org/feed.json">The Slow Web Journal</a>` +
    ` · <a class="p-author h-card" href="https://mara.example.net/" data-socialspec="@mara.example.net">Mara Lindqvist</a>` +
    ` · <time class="dt-published" datetime="2026-12-09T08:00:00Z">Dec 9, 2026</time></p>` +
    `<p><strong><a class="u-url p-name" href="${PAGE}" data-feed-href="${ITEM}">Why RSS readers are having a moment</a></strong></p>` +
    `<p class="p-summary">Algorithmic feeds are losing trust. See https://other.example/ for more.</p></blockquote>`;
const quote = `<blockquote class="sharing-card h-cite u-quotation-of" cite="${PAGE}">` +
    `<div class="e-content"><p>Nobody missed the <strong>algorithm</strong>.</p></div>` +
    `<p>— <a class="u-url p-name" href="${PAGE}" data-feed-href="${ITEM}">Why RSS readers are having a moment</a>, ` +
    `<span class="p-publication">The Slow Web Journal</span> · <span class="p-author" data-socialspec="@mara.example.net">Mara Lindqvist</span></p></blockquote>`;
const link = `<blockquote class="sharing-card h-cite"><p><strong><a class="u-url p-name" href="${PAGE}">Why RSS readers are having a moment</a></strong></p></blockquote>`;

function ok(html: string, r = rules): string {
    const result = processContent({ html }, r, 'Comment');
    if (!result.ok) throw new Error(`Expected success, got ${result.code}: ${result.text}`);
    return result.html;
}

function failure(html: string, r = rules) {
    const result = processContent({ html }, r, 'Comment');
    if (result.ok) throw new Error(`Expected failure, got ${result.html}`);
    return result;
}

describe('sharing cards (allowCards)', () => {
    it('accepts the three patterns as they are, with commentary', () => {
        expect(ok(`${share}<p>Good overview.</p>`)).toBe(`${share}<p>Good overview.</p>`);
        expect(ok(`${quote}<p>This stuck with me.</p>`)).toBe(`${quote}<p>This stuck with me.</p>`);
        expect(ok(`<p>The piece everyone sent me:</p>${link}<p>More next week.</p>`)).toBe(`<p>The piece everyone sent me:</p>${link}<p>More next week.</p>`);
        expect(ok(share)).toBe(share);
    });

    it('allows the card elements whatever the other features say, and only inside cards', () => {
        expect(failure('<p><a href="https://x.example/">x</a></p>').code).toBe('forbidden-element');
        expect(failure('<p><span>x</span></p>').code).toBe('forbidden-element');
        expect(failure('<blockquote>x</blockquote>').code).toBe('forbidden-element');
    });

    it('rejects cards where the feature is off', () => {
        expect(failure(link, { ...rules, allowCards: false })).toMatchObject({ code: 'forbidden-element', text: expect.stringContaining('allowCards') });
        // Even where a plain quote with a link would pass.
        expect(failure(link, { ...rules, allowCards: false, allowQuote: true, allowLinks: true }).text).toContain('allowCards');
    });

    it('rejects cards that break the pattern', () => {
        const fails = (html: string, code = 'invalid-card') => expect(failure(html).code).toBe(code);
        fails(link.replace(' h-cite', ''));
        fails(link.replace('h-cite', 'h-cite fancy'));
        fails(link.replace('h-cite', 'h-cite u-repost-of u-quotation-of'));
        fails(link.replace('u-url ', ''));
        fails(link.replace('p-name', 'p-name big'));
        fails(link.replace('<p><strong>', '<p><em>').replace('</strong></p>', '</em></p>'), 'forbidden-element');
        fails(link.replace('<p>', '<div>').replace('</p>', '</div>'));
        fails(link.replace('<p>', '<p><br>'), 'forbidden-element');
        fails(quote.replace('<div class="e-content"><p>Nobody missed the <strong>algorithm</strong>.</p></div>', ''));
        fails(share.replace('<p class="p-summary">', '<div class="e-content"><p>x</p></div><p class="p-summary">'));
        fails(link.replace(`href="${PAGE}"`, `href="${PAGE}" data-feed-href="http://slowweb.example.org/feed.json#x"`));
        fails(link.replace(`href="${PAGE}"`, 'href="javascript:alert(1)"'), 'invalid-url');
        fails(share.replace('2026-12-09T08:00:00Z', 'yesterday'));
        fails(share.replace('@mara.example.net', 'mara <script>'));
        fails(`<p>${link}</p>`, 'bad-nesting');
        // No cards in cards.
        fails(`<blockquote class="sharing-card h-cite"><p><a class="u-url" href="${PAGE}">a</a></p>${link}</blockquote>`, 'forbidden-element');
    });

    it('removes other attributes, and data-socialspec outside p-author', () => {
        expect(ok(link.replace('<blockquote ', '<blockquote style="color:red" ').replace('<p>', '<p id="x">')
            .replace('class="u-url', 'data-socialspec="@x.example" class="u-url'))).toBe(link);
        expect(ok(share.replace('width="1200"', 'width="huge"'))).toBe(share.replace(' width="1200"', ''));
    });

    it('checks the quoted text with the rules of the other features', () => {
        expect(failure(quote.replace('<p>Nobody', '<p><a href="https://x.example/">x</a>Nobody')).code).toBe('forbidden-element');
        expect(ok(quote.replace('<p>Nobody', '<p><a href="https://x.example/">x</a>Nobody'), { ...rules, allowLinks: true }))
            .toContain('<div class="e-content"><p><a href="https://x.example/">x</a>Nobody');
        // Classes are removed there, as everywhere outside the card's own elements.
        expect(ok(quote.replace('<p>Nobody', '<p class="p-summary">Nobody'))).toBe(quote);
    });

    it('allows longer link texts in cards', () => {
        const title = 'x'.repeat(250);
        expect(ok(link.replace('Why RSS readers are having a moment', title))).toContain(title);
        expect(failure(link.replace('Why RSS readers are having a moment', 'x'.repeat(301))).code).toBe('link-text-too-long');
    });

    it('counts cards with their visible text only, and their paragraphs not for the formatting check', () => {
        const short = { ...rules, maxLength: 200 };
        expect(share.length).toBeGreaterThan(200);
        expect(ok(`${share}<p>Wow.</p>`, short)).toContain('<p>Wow.</p>');
        expect(failure(`${share}<p>${'x'.repeat(150)}</p>`, short).code).toBe('too-long');
        expect(ok(`${share}${share}<p>Two.</p>`, { ...rules, minLength: 10 })).toContain('<p>Two.</p>');
    });

    it('does not auto-link text in cards', () => {
        expect(ok(share, { ...rules, urlAutoLinking: true })).toBe(share);
        expect(ok(`${share}<p>See https://x.example/</p>`, { ...rules, urlAutoLinking: true, allowLinks: true }))
            .toContain('<p>See <a href="https://x.example/">https://x.example/</a></p>');
    });

    it('takes no cards from Markdown', () => {
        expect(processContent({ markdown: link }, rules)).toMatchObject({ ok: true, html: expect.stringContaining('&lt;blockquote') });
    });
});

describe('sharingCards()', () => {
    it('reads kind, link, item address and account of the top-level cards', () => {
        expect(sharingCards(`<p>x</p>${share}${quote}${link}`)).toEqual([
            { kind: 'share', url: PAGE, feedHref: ITEM, socialSpec: '@mara.example.net' },
            { kind: 'quote', url: PAGE, feedHref: ITEM, socialSpec: '@mara.example.net' },
            { kind: 'link', url: PAGE },
        ]);
        expect(sharingCards('<p>none</p>')).toEqual([]);
    });
});

describe('the mention endpoint of a feed (Mentions, for Sharing and Linking notifications)', () => {
    it('is read from _mentions in JSON Feed and from the atom:link in RSS', () => {
        expect(parseFeed('{"version":"https://jsonfeed.org/version/1.1","_mentions":{"url":"https://in.example/m"},"items":[]}').mentionEndpoint)
            .toBe('https://in.example/m');
        expect(parseFeed('{"version":"https://jsonfeed.org/version/1.1","items":[]}').mentionEndpoint).toBeUndefined();
        expect(parseFeed(`<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>x</title>
            <atom:link rel="https://bigwide.net/ns/mention" href="https://in.example/m"/></channel></rss>`).mentionEndpoint).toBe('https://in.example/m');
    });
});
