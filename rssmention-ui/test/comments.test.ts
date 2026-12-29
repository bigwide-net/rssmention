import { commentTree, countComments, expand, loadTree, type ThreadContext } from '../src/comments';
import { clearFeedCache } from '../src/data';

const F = 'https://fb.example/groups/g/comments/P000000001';
type Spec = [string, Spec[]];

/** Feeds for a tree of comments: each spec is [segment, replies]. */
function feeds(specs: Spec[]): Record<string, object> {
    const out: Record<string, object> = {};
    const level = (parent: string, url: string, specs: Spec[], depth: number) => {
        out[url] = {version: 'https://jsonfeed.org/version/1.1', items: specs.map(([seg, replies], i) => {
            const id = `${parent}-${seg}`;
            const replyUrl = `${F}/${id}/comments.json`;
            if (replies.length)
                level(id, replyUrl, replies, depth + 1);
            return {id, content_html: `<p>${id}</p>`, date_published: new Date(Date.UTC(2026, 0, 1, depth, i)).toISOString(), authors: [{name: 'A'}],
                _source: {markdown: `**${id}**`, comments: {feedUrl: replyUrl, count: replies.length}}};
        })};
    };
    level('P000000001', `${F}/comments.json`, specs, 1);
    return out;
}

let requests: string[];
function mockFetch(data: Record<string, object>) {
    requests = [];
    globalThis.fetch = jest.fn(async (url: string) => {
        requests.push(url);
        const body = data[url];
        return {ok: !!body, status: body ? 200 : 404, text: async () => JSON.stringify(body)};
    }) as any;
}

const TREE: Spec[] = [
    ['aaaaa', [['bbbbb', [['ccccc', [['ddddd', []]]]]], ['eeeee', []]]],
    ['fffff', []],
    ['ggggg', [['hhhhh', []]]],
];

beforeEach(() => clearFeedCache());

test('loads the whole tree within the budget', async () => {
    mockFetch(feeds(TREE));
    const tree = (await loadTree(`${F}/comments.json`))!;
    expect(tree.map(n => n.id.slice(-5))).toEqual(['aaaaa', 'fffff', 'ggggg']);
    expect(tree[0].replies![0].replies![0].replies![0].id).toBe('P000000001-aaaaa-bbbbb-ccccc-ddddd');
    expect(countComments(tree)).toBe(8);
    // Comments without replies are not requested.
    expect(requests).toHaveLength(5);
});

test('stops at the budget, breadth first, and loads the rest on demand', async () => {
    mockFetch(feeds(TREE));
    const tree = (await loadTree(`${F}/comments.json`, 3))!;
    expect(tree[0].replies).toBeDefined();
    expect(tree[2].replies).toBeDefined();
    expect(tree[0].replies![0].replies).toBeUndefined();
    // Unloaded replies count as far as the feeds tell: comments only give their direct replies.
    expect(countComments(tree)).toBe(7);
    await expand(tree, 10);
    expect(tree[0].replies![0].replies![0].replies).toHaveLength(1);
});

describe('rendering', () => {
    const ctx = (maxDepth = 3): ThreadContext => ({
        submissions: {url: 'https://fb.example/groups/g/comment', policies: {comments: {maxDepth}}},
        host: 'forum.example',
        open: true,
        permalink: id => `/p/board/g/post/P000000001#${id}`,
    });

    test('bare URLs in Markdown are links only where the rules auto-link URLs', async () => {
        const item = {id: 'P000000001-aaaaa', content_html: '<p>see https://spam.example/</p>', date_published: '2026-01-01T00:00:00Z', authors: [{name: 'A'}],
            _source: {markdown: 'see https://spam.example/ and [this](https://ok.example/)'}};
        mockFetch({[`${F}/comments.json`]: {version: 'https://jsonfeed.org/version/1.1', items: [item]}});
        const links = (c: ThreadContext) => [...commentTree(tree, c).querySelectorAll('.fb-comment-body a')].map(a => a.getAttribute('href'));
        const tree = (await loadTree(`${F}/comments.json`))!;
        const rules = (urlAutoLinking?: boolean) => ({...ctx(), submissions: {url: 'https://fb.example/groups/g/comment', policies: {comments: {urlAutoLinking}}}});
        expect(links(rules())).toEqual(['https://ok.example/']);
        expect(links(rules(true))).toEqual(['https://spam.example/', 'https://ok.example/']);
        expect(links({...ctx(), submissions: undefined})).toEqual(['https://spam.example/', 'https://ok.example/']);
    });

    test('nested lists, Markdown bodies, Reply up to maxDepth', async () => {
        mockFetch(feeds(TREE));
        const el = commentTree((await loadTree(`${F}/comments.json`))!, ctx());
        const deepest = el.querySelector('[id="P000000001-aaaaa-bbbbb-ccccc"]')!;
        expect(deepest.querySelector('.fb-comment-body strong')!.textContent).toBe('P000000001-aaaaa-bbbbb-ccccc');
        expect(el.querySelectorAll('.fb-comments > .fb-comment')).toHaveLength(3);
        const replyOf = (id: string) => [...el.querySelector(`[id="${id}"] > .fb-comment-box .fb-comment-actions`)!.children].some(b => b.textContent == 'Reply');
        expect(replyOf('P000000001-aaaaa-bbbbb')).toBe(true);
        expect(replyOf('P000000001-aaaaa-bbbbb-ccccc')).toBe(false);
    });

    test('the reply panel recommends a reader with @host; the address and endpoint are technical details', async () => {
        mockFetch(feeds(TREE));
        const el = commentTree((await loadTree(`${F}/comments.json`))!, ctx());
        document.body.replaceChildren(el);
        const button = [...el.querySelectorAll<HTMLButtonElement>('#P000000001-fffff button')].find(b => b.textContent == 'Reply')!;
        button.click();
        const panel = el.querySelector('.fb-reply-panel')!;
        expect(panel.querySelector('.fb-reply-intro')!.textContent).toMatch(/like Downread\. Add @forum\.example there/);
        expect(panel.querySelector<HTMLInputElement>(':scope > .fb-copy input')!.value).toBe('@forum.example');
        const details = panel.querySelector('details')!;
        expect(details.open).toBe(false);
        expect(details.querySelector('summary')!.textContent).toBe('Technical details');
        expect([...details.querySelectorAll<HTMLInputElement>('input')].map(i => i.value))
            .toEqual([`${F}/comments.json#P000000001-fffff`, 'https://fb.example/groups/g/comment']);
        button.click();
        expect(el.querySelector('.fb-reply-panel')).toBeNull();
    });

    test('collapsing a thread says how many replies it hides', async () => {
        mockFetch(feeds(TREE));
        const el = commentTree((await loadTree(`${F}/comments.json`))!, ctx());
        const first = el.querySelector('#P000000001-aaaaa')!;
        (first.querySelector('.fb-collapse') as HTMLElement).click();
        expect(first.classList.contains('fb-collapsed')).toBe(true);
        expect(first.querySelector('.fb-collapsed-count')!.textContent).toBe(' (4 replies hidden)');
    });

    test('"Show n replies" loads what the budget left out', async () => {
        mockFetch(feeds(TREE));
        const el = commentTree((await loadTree(`${F}/comments.json`, 1))!, ctx());
        const more = el.querySelector<HTMLButtonElement>('#P000000001-aaaaa > .fb-more')!;
        expect(more.textContent).toBe('Show 2 replies');
        more.click();
        await new Promise(r => setTimeout(r, 0));
        await new Promise(r => setTimeout(r, 0));
        expect(el.querySelector('#P000000001-aaaaa > .fb-replies')).not.toBeNull();
        expect(el.querySelector('[id="P000000001-aaaaa-bbbbb-ccccc-ddddd"]')).not.toBeNull();
    });

    test('mentions are links', () => {
        const el = commentTree([{id: 'm1', feedUrl: `${F}/comments.json`, depth: 1, item: {id: 'm1', title: 'A post elsewhere', url: 'https://blog.example/p/1',
            authors: [{name: 'Eve'}], _mention: {republish: 'link'}}}], ctx());
        expect(el.querySelector('.fb-mention-link a')!.getAttribute('href')).toBe('https://blog.example/p/1');
        expect(el.querySelector('.fb-comment-actions')).toBeNull();
    });

    test('bodies keep an "In reply to" paragraph (the former JSON Feed Source fallback) as ordinary content', () => {
        const el = commentTree([{id: 'r', feedUrl: `${F}/comments.json`, depth: 1, item: {id: 'r',
            content_html: '<p class="without-extension-source-inreplyto">In reply to <a href="https://fb.example/x">Board</a></p><p>Agreed</p>'}}], ctx());
        expect(el.querySelector('.fb-comment-body')!.textContent).toBe('In reply to BoardAgreed');
    });

    test('untrusted HTML is rendered without scripts or handlers', () => {
        const el = commentTree([{id: 'x', feedUrl: `${F}/comments.json`, depth: 1, item: {id: 'x',
            content_html: '<p onclick="x()">hi <img src=x onerror="alert(1)"><a href="javascript:alert(1)">l</a></p><script>alert(1)</script>'}}], ctx());
        const body = el.querySelector('.fb-comment-body')!;
        expect(body.querySelector('script, [onclick], [onerror]')).toBeNull();
        expect(body.querySelector('a')?.getAttribute('href') ?? '').not.toMatch(/javascript/);
    });
});
