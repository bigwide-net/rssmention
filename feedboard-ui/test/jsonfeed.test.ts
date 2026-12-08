import { excerpt, itemAuthor, itemHtml, itemText, replyTotal, toPost, withoutReplyFallback } from '../src/jsonfeed';
import { replyFallbackHtml } from '../src/reply';

test('text of HTML and Markdown bodies', () => {
    expect(itemText({content_html: '<p>One <b>two</b></p><p>three</p><script>x()</script>'})).toBe('One two three');
    expect(itemText({_source: {markdown: '# Hi\n\nSee [the page](https://x.example) ![img](a.png)'}})).toBe('Hi See the page');
    expect(itemText({content_text: ' a\n b '})).toBe('a b');
});

test('excerpts cut at a word', () => {
    expect(excerpt('short', 10)).toBe('short');
    expect(excerpt('the quick brown fox jumps', 18)).toBe('the quick brown…');
});

test('authors with SocialSpec handles', () => {
    expect(itemAuthor({authors: [{name: 'Bob'}], _source: {accounts: {socialspec: '@Bob.Example.net'}}})).toEqual({name: 'Bob', url: undefined, handle: 'bob.example.net'});
    expect(itemAuthor({author: {name: 'Al', url: 'javascript:x'}, _source: {accounts: {socialspec: 'not a domain'}}})).toEqual({name: 'Al', url: undefined, handle: undefined});
});

test('reply totals', () => {
    expect(replyTotal({_source: {comments: {count: 2, total: 7}}})).toBe(7);
    expect(replyTotal({_source: {comments: {count: 2}}})).toBe(2);
    expect(replyTotal({_source: {comments: {count: -1}}})).toBeUndefined();
});

describe('the inReplyTo fallback (RFC-1, RFC-8)', () => {
    const FALLBACK = '<p class="without-extension-source-inreplyto">In reply to <a href="https://fb.example/g/posts.json#p1">Board</a></p>';

    test('is removed with its content', () => {
        expect(withoutReplyFallback(FALLBACK + '<p>Hi <b>there</b></p>')).toBe('<p>Hi <b>there</b></p>');
        expect(withoutReplyFallback('<div class="a  without-extension-source-inreplyto\tb"><p>x</p></div><p>y</p>')).toBe('<p>y</p>');
        expect(withoutReplyFallback('<p>no fallback &amp; untouched')).toBe('<p>no fallback &amp; untouched');
    });

    test('only for the exact class token', () => {
        for (const cls of ['without-extension-source-inreplyto-x', 'Without-Extension-Source-InReplyTo', 'without-extension-actions'])
            expect(withoutReplyFallback(`<p class="${cls}">In reply to</p><p>y</p>`)).toContain('In reply to');
    });

    test('is not in bodies, excerpts or post descriptions, with or without inReplyTo', () => {
        const item = {content_html: FALLBACK + '<p>Hello there</p>'};
        expect(itemText(item)).toBe('Hello there');
        expect(itemHtml(item, 'https://fb.example/')).toBe('<p>Hello there</p>');
        expect(toPost({...item, _source: {inReplyTo: 'https://fb.example/g/posts.json#p1'}}, 'https://fb.example/').description).toBe('<p>Hello there</p>');
    });

    test('the reply panel offers the line with the address, escaped', () => {
        expect(replyFallbackHtml('https://fb.example/c.json#a&b"c'))
            .toBe('<p class="without-extension-source-inreplyto">In reply to <a href="https://fb.example/c.json#a&amp;b&quot;c">https://fb.example/c.json#a&amp;b&quot;c</a></p>');
    });
});
