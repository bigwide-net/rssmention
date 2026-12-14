// Writes an example forum into example/, as rssmention serves it: /.well-known/host-meta.json with three
// boards, the home page and a page, the avatar, and for each board its posts feed, RFC-13 archives and
// the replies feeds of its posts and comments (with _source.comments, _submissions, _commenting, _reactions).
// URLs use https://forum.example, which the dev server (scripts/serve.mjs) replaces with its origin.
//
//   node scripts/make-example.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(dir, 'example');
const BASE = 'https://forum.example';
const NS = 'https://bigwide.net/ns/';
const RSSMENTION_NS = 'https://github.com/bigwide-net/RFCs/blob/main/RFC-4-Feed-Submissions.md';
const SOURCE_ABOUT = 'https://github.com/bigwide-net/RFCs/blob/main/RFC-1-Source-for-JSON-Feeds.md';
const ARCHIVE_ABOUT = 'https://github.com/bigwide-net/RFCs/blob/main/RFC-13-JSON-Feed-Archives.md';
const ARCHIVE_SIZE = 5;
const FEED_FILE_SIZE = 5;

fs.rmSync(out, { recursive: true, force: true });
const write = (file, content) => {
    const p = path.join(out, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content == 'string' ? content : JSON.stringify(content, null, 1));
};

// Deterministic ids in rssmention's format (lib/ids.ts): 10 base62 characters, then -<5 base36> per level.
let seed = 42;
const rand = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
const chars = (alphabet, n) => Array.from({ length: n }, () => alphabet[rand(alphabet.length)]).join('');
const postGuid = () => chars('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz', 10);
const commentGuid = parent => `${parent}-${chars('0123456789abcdefghijklmnopqrstuvwxyz', 5)}`;

// RFC-16 counts for some items, with a generator of their own, so that the ids stay as they are.
let reactionSeed = 7;
const reactionRand = n => (reactionSeed = (reactionSeed * 1103515245 + 12345) % 2147483648) % n;
function reactions(board) {
    const emoji = [...new Intl.Segmenter().segment(board.reactions ?? '')].map(g => g.segment);
    const counts = Object.fromEntries(emoji.filter(() => reactionRand(3)).map(e => [e, 1 + reactionRand(reactionRand(4) ? 4 : 15)]));
    return emoji.length && reactionRand(3) && Object.keys(counts).length ? { _reactions: counts } : {};
}

const now = Date.now();
const hoursAgo = h => new Date(now - h * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');

const escape = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Enough Markdown for the example: paragraphs, quotes, lists, code, bold, italics, links. */
function html(md) {
    const inline = s => escape(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
    return md.trim().split(/\n\s*\n/).map(block => {
        if (block.startsWith('```'))
            return `<pre><code>${escape(block.replace(/^```\w*\n?|```$/g, ''))}</code></pre>`;
        if (block.startsWith('> '))
            return `<blockquote><p>${inline(block.replace(/^> ?/gm, ''))}</p></blockquote>`;
        if (/^- /.test(block))
            return `<ul>${block.split('\n').map(l => `<li>${inline(l.replace(/^- /, ''))}</li>`).join('')}</ul>`;
        return `<p>${inline(block).replace(/\n/g, '<br>')}</p>`;
    }).join('\n');
}

const PEOPLE = {
    maren: { name: 'Maren Holt', handle: 'maren.example.net' },
    tomas: { name: 'Tomás Rey', handle: 'tomasrey.example.org' },
    ines: { name: 'Ines Vogel', handle: 'ines.example.com' },
    dev: { name: 'Devika Rao', handle: 'devika.example.net' },
    olu: { name: 'Olu Adeyemi' },
    kim: { name: 'Kim Sørensen', handle: 'kim.example.org' },
    sam: { name: 'Sam Whitfield' },
    admin: { name: 'Riverbend Commons', handle: 'riverbend.example' },
};

function author(key) {
    const p = PEOPLE[key];
    return { authors: [{ name: p.name }], accounts: p.handle ? { socialspec: '@' + p.handle } : undefined, home: p.handle ? `https://${p.handle}` : 'https://blog.example.com/' + key };
}

const BOARDS = [
    {
        id: 'general', name: 'General Discussion', topic: 'Anything about the neighbourhood that doesn’t fit elsewhere.',
        posts: true, tos: `${BASE}/rules.md`, reactions: '👍❤️😂😮🎉',
        threads: [
            { by: 'tomas', h: 400, title: 'Welcome thread: introduce yourself', md: 'New here? Say hello and tell us which part of Riverbend you live in.', comments: [
                ['maren', 'Hi all! Maren, from the north bank. I mostly care about the community garden.', []],
                ['olu', 'Olu here, moved in last spring. Glad this exists.', [['tomas', 'Welcome, Olu!', []]]],
            ] },
            { by: 'ines', h: 330, title: 'Bus 14 timetable changes', md: 'The new timetable starts next month. The last bus on weekdays leaves at 22:40 instead of 23:30.', comments: [
                ['sam', 'That’s a real problem for shift workers at the hospital.', []],
            ] },
            { by: 'kim', h: 300, title: 'Lost cat near the bridge', md: 'Grey tabby, answers to *Pixel*. Collar with a small bell.', comments: [] },
            { by: 'dev', h: 220, title: 'Ideas for the empty lot on Mill Street', md: 'The city asked for suggestions. A few that came up at the last meeting:\n\n- a small playground\n- raised beds for the garden group\n- a covered bike shelter', comments: [
                ['maren', 'Raised beds, obviously. We have a waiting list of 30 people.', [
                    ['sam', 'Could it be both? The lot is large enough for beds along the back fence.', []],
                ]],
                ['olu', 'A bike shelter would be used every day. A playground only when the weather is good.', []],
            ] },
            { by: 'tomas', h: 140, title: 'Street party on the 21st: who helps?', md: 'We need people for setup (from 10:00), the grill and clean-up. Reply with what you can do.', comments: [
                ['ines', 'Setup, and I can bring two folding tables.', []],
                ['kim', 'Grill, if someone else handles the vegetarian side.', [['dev', 'I’ll take the vegetarian grill.', [['kim', 'Deal.', []]]]]],
                ['olu', 'Clean-up crew. Do we have enough bin bags?', []],
            ] },
            { by: 'maren', h: 30, title: 'Should the forum have a marketplace board?', md: 'People keep posting things for sale in General. A separate board would keep this one readable.\n\nWhat do you think?', comments: [
                ['dev', 'Yes, but with a rule that posts expire after a month.', [
                    ['maren', 'Posts can’t expire here, but moderators could close old ones.', [
                        ['dev', 'Closing works for me. As long as the list stays readable.', [
                            ['tomas', 'Closed posts still show up in the list though, right?', [
                                ['maren', 'They do, with comments closed. That seems fine.', []],
                            ]],
                        ]],
                    ]],
                ]],
                ['sam', 'Against. It’s a neighbourhood forum, not a shop.\n\n> People keep posting things for sale\n\nTwo posts in a year isn’t “keep posting”.', [
                    ['kim', 'It was more like five, but I agree it’s not a flood.', []],
                ]],
                ['ines', 'No strong opinion. A board costs nothing, though.', []],
            ] },
            { by: 'olu', h: 9, md: 'Does anyone know why the water was off on Elm Road this morning? No notice from the utility.', comments: [
                ['kim', 'Burst pipe at the corner of Elm and 3rd. They fixed it by noon.', []],
            ] },
            { by: 'ines', h: 2, title: 'Photos from the river clean-up', md: 'Thanks to the 24 people who came on Saturday. We filled 31 bags.', image: `${BASE}/media/cleanup.svg`, comments: [] },
        ],
    },
    {
        id: 'help', name: 'Help & Questions', topic: 'Questions about the forum, and about posting from your own feed.',
        posts: true, reactions: '👍',
        threads: [
            { by: 'sam', h: 200, title: 'How do I post here without an account?', md: 'I keep reading that posts come from “your own feed”. What does that mean in practice?', comments: [
                ['admin', 'You publish the post in a feed you control (a blog’s RSS, or a JSON Feed on your own domain), with `inReplyTo` set to the board’s address. Then you send a webmention to the board. Each board’s **New post** button shows both addresses.', [
                    ['sam', 'And replies work the same way, with the comment’s address?', [
                        ['admin', 'Exactly. Every comment has a **Reply** button that shows its address.', []],
                    ]],
                ]],
            ] },
            { by: 'dev', h: 50, title: 'Can I edit a comment after posting?', md: 'I made a typo in a reply yesterday.', comments: [
                ['admin', 'Yes: edit the item in your feed and send the webmention again. The forum picks up the new version.\n\n```\nsource=https://you.example/feed.json#c-17\ntarget=https://forum.example/groups/help/posts.json#…\n```', []],
            ] },
        ],
    },
    {
        id: 'announcements', name: 'Announcements', topic: 'News from the moderators.',
        posts: false, reactions: '👍❤️',
        threads: [
            { by: 'admin', h: 600, title: 'The forum is open', md: 'Welcome to Riverbend Commons! Please read the [rules](/rules.md) before posting.', comments: [
                ['maren', 'Great to have this. Thanks for setting it up.', []],
            ] },
            { by: 'admin', h: 72, title: 'New board: Help & Questions', md: 'Questions about how the forum works now have their own board.', closed: true, comments: [] },
        ],
    },
];

function submissions(board) {
    const comments = { minLength: 1, maxLength: 10000, allowEdit: true, allowDelete: true, commentLimit: 1000, maxDepth: 5, title: 'none' };
    return {
        about: RSSMENTION_NS,
        url: `${BASE}/groups/${board.id}/comment`,
        ...(board.tos ? { tos: board.tos } : {}),
        policies: { ...(board.posts ? { posts: { minLength: 1, maxLength: 20000, title: 'optional', allowEdit: true } } : {}), comments,
            ...(board.reactions ? { reactions: board.reactions } : {}) },
        republish: 'full',
    };
}

/** The "In reply to …" line that rssmention starts comments with (RFC-1 fallback HTML, RFC-4). */
const inReplyLine = (href, text) =>
    `<p class="without-extension-source-inreplyto">In reply to <a href="${escape(href).replace(/"/g, '&quot;')}">${escape(text)}</a></p>`;

/** Writes the replies feed of `parentGuid` (whose page is `parentUrl`) and returns the number of replies at all levels. */
function writeReplies(board, postGuid, parentGuid, parentTitle, parentUrl, specs, h0) {
    const sub = parentGuid == postGuid ? '' : `/${parentGuid}`;
    const feedUrl = `${BASE}/groups/${board.id}/comments/${postGuid}${sub}/comments.json`;
    let total = 0;
    const items = specs.map(([by, md, replies], i) => {
        const guid = commentGuid(parentGuid);
        const a = author(by);
        const h = h0 - (i + 1) * (1 + rand(5));
        const count = replies.length;
        const url = `${a.home}/comments/${guid.slice(-5)}`;
        total += 1 + writeReplies(board, postGuid, guid, undefined, url, replies, h);
        const parentFeed = parentGuid == postGuid ? `${BASE}/groups/${board.id}/posts.json` : parentFeedOf(board, postGuid, parentGuid);
        return {
            id: guid,
            url,
            content_html: inReplyLine(parentUrl, parentTitle ?? `${parentFeed}#${parentGuid}`) + html(md),
            date_published: hoursAgo(Math.max(h, 0.2)),
            authors: a.authors,
            _source: {
                about: SOURCE_ABOUT, markdown: md, ...(a.accounts ? { accounts: a.accounts } : {}),
                inReplyTo: { value: `${parentGuid == postGuid ? `${BASE}/groups/${board.id}/posts.json` : parentFeedOf(board, postGuid, parentGuid)}#${parentGuid}`,
                    feedUrl: parentGuid == postGuid ? `${BASE}/groups/${board.id}/posts.json` : parentFeedOf(board, postGuid, parentGuid), ...(parentTitle ? { feedTitle: parentTitle } : {}) },
                comments: { feedUrl: `${BASE}/groups/${board.id}/comments/${postGuid}/${guid}/comments.json`, count },
            },
            ...reactions(board),
        };
    });
    if (specs.length || parentGuid == postGuid)
        write(new URL(feedUrl).pathname, {
            version: 'https://jsonfeed.org/version/1.1',
            title: `${board.name}: replies to ${parentGuid == postGuid ? `"${parentTitle ?? 'a post'}"` : 'a comment'}`,
            description: board.topic,
            home_page_url: feedUrl,
            feed_url: feedUrl,
            _submissions: submissions(board),
            items,
        });
    return total;
}

/** The feed that holds the comment `guid`: the replies feed of its parent. */
function parentFeedOf(board, postGuid, guid) {
    const parent = guid.slice(0, guid.lastIndexOf('-'));
    return `${BASE}/groups/${board.id}/comments/${postGuid}${parent == postGuid ? '' : `/${parent}`}/comments.json`;
}

const hostLinks = [];
for (const board of BOARDS) {
    const postsUrl = `${BASE}/groups/${board.id}/posts.json`;
    const items = board.threads.map((t, index) => {
        const guid = postGuid();
        const a = author(t.by);
        const total = writeReplies(board, guid, guid, t.title ?? board.name, `${a.home}/posts/${index + 1}`, t.comments, t.h);
        return {
            id: guid,
            url: `${a.home}/posts/${index + 1}`,
            ...(t.title ? { title: t.title } : {}),
            content_html: html(t.md),
            date_published: hoursAgo(t.h),
            ...(t.image ? { image: t.image } : {}),
            authors: a.authors,
            _source: {
                about: SOURCE_ABOUT, markdown: t.md, ...(a.accounts ? { accounts: a.accounts } : {}),
                comments: { feedUrl: `${BASE}/groups/${board.id}/comments/${guid}/comments.json`, count: t.comments.length, total },
            },
            _archive: { index },
            _commenting: { about: RSSMENTION_NS, allowComments: !t.closed },
            ...reactions(board),
        };
    });
    const archives = [];
    for (let i = 0; i < items.length; i += ARCHIVE_SIZE)
        archives.push(items.slice(i, i + ARCHIVE_SIZE));
    const archiveUrl = n => `${BASE}/groups/${board.id}/archive/posts.${String(n).padStart(6, '0')}.json`;
    const withArchives = archives.length > 1;
    archives.forEach((archive, n) => withArchives && write(new URL(archiveUrl(n)).pathname, {
        version: 'https://jsonfeed.org/version/1.1',
        title: `${board.name} (archive ${n})`,
        description: board.topic,
        home_page_url: archiveUrl(n),
        feed_url: archiveUrl(n),
        ...(n ? { next_url: archiveUrl(n - 1) } : {}),
        _archive: { about: ARCHIVE_ABOUT, updates_url: postsUrl, number: n, ...(n == archives.length - 1 ? { next_index: items.length } : {}) },
        items: [...archive].reverse(),
    }));
    write(new URL(postsUrl).pathname, {
        version: 'https://jsonfeed.org/version/1.1',
        title: board.name,
        description: board.topic,
        home_page_url: postsUrl,
        feed_url: postsUrl,
        ...(withArchives ? { next_url: archiveUrl(archives.length - 1) } : {}),
        _submissions: submissions(board),
        ...(withArchives ? { _archive: { about: ARCHIVE_ABOUT, archive_url: archiveUrl(archives.length - 1),
            archive_template: `${BASE}/groups/${board.id}/archive/posts.{number}.json`, archive_size: ARCHIVE_SIZE } } : {}),
        items: items.slice(-FEED_FILE_SIZE).reverse(),
    });
    hostLinks.push({ rel: NS + 'feed', type: 'application/feed+json', href: postsUrl, titles: { default: board.name } });
}

write('.well-known/host-meta.json', {
    properties: {
        [NS + 'title']: 'Riverbend Commons',
        [NS + 'summary']: 'The neighbourhood forum of Riverbend: news, questions and plans.',
        [NS + 'avatar']: `${BASE}/icon.svg`,
    },
    links: [
        ...hostLinks,
        { rel: NS + 'webpup-pages', type: 'text/markdown', href: `${BASE}/index.md`, properties: { [NS + 'webpup-homepage']: 'true' } },
        { rel: NS + 'webpup-pages', type: 'text/markdown', href: `${BASE}/rules.md`, titles: { default: 'Rules' } },
    ],
});

write('index.md', `Welcome to **Riverbend Commons**, the forum of the neighbourhood. Everybody can read along. To post or
reply, publish in your own feed: every board and every comment shows the address to reply to.
Read the [rules](/rules.md) first.
`);
write('rules.md', `# Rules

1. Be kind. Disagree with ideas, not with people.
2. No ads, except in threads that ask for offers.
3. Keep personal data of others out of your posts.
4. Moderators may close threads and remove posts that break these rules.
`);
write('icon.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="10" fill="#2d5b88"/>
<path d="M8 40c8-6 16-6 24 0s16 6 24 0" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round"/>
<path d="M8 28c8-6 16-6 24 0s16 6 24 0" fill="none" stroke="#9cc3e6" stroke-width="4" stroke-linecap="round"/></svg>
`);
write('media/cleanup.svg', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"><rect width="800" height="400" fill="#c9d8c5"/>
<path d="M0 260c120-30 240-30 400 0s280 30 400 0v140H0z" fill="#6f95b0"/><path d="M0 300c140-25 260-25 400 0s260 25 400 0v100H0z" fill="#557d99"/>
<g fill="#33463a">${Array.from({ length: 9 }, (_, i) => `<rect x="${80 + i * 72}" y="${190 + (i % 3) * 8}" width="34" height="48" rx="6"/>`).join('')}</g></svg>
`);
console.log(`example forum written to ${path.relative(process.cwd(), out) || '.'}`);
