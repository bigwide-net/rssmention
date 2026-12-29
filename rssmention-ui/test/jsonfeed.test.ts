import { excerpt, itemAuthor, itemHtml, itemText, replyTotal, toPost } from '../src/jsonfeed';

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

test('an "In reply to" paragraph (the former JSON Feed Source fallback) is ordinary content', () => {
    const item = {content_html: '<p class="without-extension-source-inreplyto">In reply to <a href="https://fb.example/g/posts.json#p1">Board</a></p><p>Hello there</p>'};
    expect(itemText(item)).toBe('In reply to Board Hello there');
    expect(itemHtml(item, 'https://fb.example/')).toBe(item.content_html);
});
