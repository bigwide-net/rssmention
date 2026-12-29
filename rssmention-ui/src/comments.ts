// A post's comment tree. rssmention publishes the direct replies of every post and comment as a feed of
// its own (source:comments feedUrl, with the number of replies), so the tree is loaded level by level:
// breadth first, a limited number of feeds at once and in total (MAX_FEEDS). Replies beyond that get a
// "Show n replies" button that loads their subtree. Mentions (_mention) are shown as links.
import { addHtml, newHtml } from '@lib/postviewer/src/dom';
import { formatPublishedTime } from '@lib/postviewer/src/format';
import { markImageBlocks } from '@lib/postviewer/src/image-blocks';
import { renderMarkdown } from '@lib/postviewer/src/markdown';
import { renderSimpleHtml } from '@lib/postviewer/src/simple-html';
import { loadFeed } from './data';
import { allowsComments, isMention, itemAuthor, itemComments, itemDate, itemId, replyTotal, str, type JsonFeedItem, type Submissions } from './jsonfeed';
import { reactionsBar } from './reactions';
import { itemAddress, replyPanel, replyToggle } from './reply';

/** Feeds loaded for a page's tree before the rest waits for "Show n replies". */
export const MAX_FEEDS = 40;
/** Feeds loaded by a "Show n replies" button. */
export const MORE_FEEDS = 20;
const CONCURRENCY = 6;

export interface CommentNode {
    item: JsonFeedItem;
    id: string;
    /** The feed it is in: a reply to it targets <feedUrl>#<id>. */
    feedUrl: string;
    /** 1 for replies to the post, 2 for replies to those, ... */
    depth: number;
    /** Its replies, once loaded. */
    replies?: CommentNode[];
    /** Its replies feed could not be loaded. */
    failed?: boolean;
}

/** The comments in a replies feed, oldest first; undefined if the feed can't be loaded. */
export async function loadLevel(feedUrl: string, depth: number): Promise<CommentNode[] | undefined> {
    const feed = await loadFeed(feedUrl);
    if (!feed)
        return undefined;
    const nodes = feed.items.map(item => ({item, id: itemId(item), feedUrl, depth}))
        .filter((n): n is CommentNode => !!n.id);
    const time = (n: CommentNode) => itemDate(n.item)?.getTime();
    return nodes.every(n => time(n) != undefined) ? nodes.sort((a, b) => time(a)! - time(b)!) : nodes;
}

/** Whether a comment has replies that aren't loaded yet. */
export const hasUnloaded = (n: CommentNode) =>
    !n.replies && !n.failed && !isMention(n.item) && !!itemComments(n.item).feedUrl && itemComments(n.item).count != 0;

async function pool<T>(items: T[], run: (item: T) => Promise<void>, concurrency = CONCURRENCY): Promise<void> {
    const queue = [...items];
    await Promise.all(Array.from({length: Math.min(concurrency, queue.length)}, async () => {
        for (let item = queue.shift(); item; item = queue.shift())
            await run(item);
    }));
}

async function loadReplies(n: CommentNode): Promise<void> {
    const replies = await loadLevel(itemComments(n.item).feedUrl!, n.depth + 1);
    if (replies)
        n.replies = replies;
    else
        n.failed = true;
}

/** Loads the replies below `nodes`, breadth first, at most `budget` feeds. Returns the budget left. */
export async function expand(nodes: CommentNode[], budget: number): Promise<number> {
    let level = nodes.flatMap(function unloaded(n): CommentNode[] {
        return hasUnloaded(n) ? [n] : (n.replies ?? []).flatMap(unloaded);
    });
    while (level.length && budget > 0) {
        const batch = level.slice(0, budget);
        budget -= batch.length;
        await pool(batch, loadReplies);
        level = batch.flatMap(n => (n.replies ?? []).filter(hasUnloaded));
    }
    return budget;
}

/** The tree of the comments in `feedUrl` (a post's replies feed); undefined if it can't be loaded. */
export async function loadTree(feedUrl: string, budget = MAX_FEEDS): Promise<CommentNode[] | undefined> {
    const top = await loadLevel(feedUrl, 1);
    if (top)
        await expand(top, budget - 1);
    return top;
}

/** The number of comments in a tree, at all levels, counting replies that aren't loaded. */
export function countComments(nodes: CommentNode[]): number {
    return nodes.reduce((sum, n) => sum + 1 + (n.replies ? countComments(n.replies) : isMention(n.item) ? 0 : replyTotal(n.item) ?? 0), 0);
}

/* ---------- Rendering ---------- */

export interface ThreadContext {
    submissions?: Submissions;
    /** The forum's host, for "add @host" in the reply panel. */
    host: string;
    /** Whether the post takes replies at all. */
    open: boolean;
    /** The link to a comment on the post's page. */
    permalink: (id: string) => string;
}

const textAsHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>');

const repliesLabel = (n: number) => n == 1 ? '1 reply' : `${n.toLocaleString()} replies`;

/**
 * The comment's body: its Markdown, else its HTML, both rendered as DOM only (untrusted). Bare URLs in the Markdown
 * become links only if `linkify`: the server checked the Markdown without (Comment HTML urlAutoLinking).
 */
function commentBody(item: JsonFeedItem, base: string, linkify: boolean): HTMLElement {
    const markdown = str(item._source?.markdown);
    const html = str(item.content_html) ?? (str(item.content_text) && textAsHtml(item.content_text!.trim()));
    const body = newHtml('div', {class: 'fb-comment-body commentBody'}, markdown ? renderMarkdown(markdown, base, {linkify}) : html ? renderSimpleHtml(html, base) : []);
    markImageBlocks(body);
    return body;
}

/** The author: their name, linking to their site (SocialSpec handle, else the author URL), and @handle. */
export function authorParts(item: JsonFeedItem): HTMLElement[] {
    const {name, url, handle} = itemAuthor(item);
    const site = handle ? `https://${handle}/` : url;
    const label = name ?? handle ?? 'Anonymous';
    const parts = [site ? newHtml('a', {class: 'fb-author', href: site, target: '_blank', rel: 'noopener'}, label) : newHtml('span', {class: 'fb-author'}, label)];
    if (handle && name)
        parts.push(newHtml('span', {class: 'fb-handle'}, '@' + handle));
    return parts;
}

export function timeParts(item: JsonFeedItem, link?: string, cls = 'fb-time'): HTMLElement[] {
    const date = itemDate(item);
    if (!date)
        return [];
    const attrs = {class: cls, title: date.toLocaleString(), ...(link ? {href: link} : {})};
    const parts = [newHtml(link ? 'a' : 'span', attrs, newHtml('time', {datetime: date.toISOString()}, formatPublishedTime(date.toISOString())))];
    const modified = new Date(item.date_modified ?? '');
    if (!isNaN(modified.getTime()) && modified.getTime() - date.getTime() > 60_000)
        parts.push(newHtml('span', {class: 'fb-edited', title: `Edited ${modified.toLocaleString()}`}, 'edited'));
    return parts;
}

const dot = () => newHtml('span', {class: 'fb-dot', 'aria-hidden': 'true'}, '·');

function mention(n: CommentNode): HTMLElement {
    const title = str(n.item.title) ?? str(n.item.url) ?? 'a post';
    const url = str(n.item.url);
    return newHtml('li', {class: 'fb-comment fb-mention', id: n.id}, newHtml('div', {class: 'fb-comment-box'}, [
        newHtml('div', {class: 'fb-comment-meta'}, [
            newHtml('span', {class: 'fb-mention-label'}, 'Mentioned'), dot(), ...authorParts(n.item), dot(), ...timeParts(n.item),
        ]),
        newHtml('p', {class: 'fb-mention-link'}, url && /^https?:\/\//i.test(url) ? newHtml('a', {href: url, target: '_blank', rel: 'noopener'}, title) : title),
    ]));
}

/** "Show n replies": loads the subtree of `n` and puts it in place of the button. */
function moreButton(n: CommentNode, ctx: ThreadContext): HTMLElement {
    const total = replyTotal(n.item);
    const button = newHtml('button', {type: 'button', class: 'fb-more'}, total ? `Show ${repliesLabel(total)}` : 'Show replies') as HTMLButtonElement;
    button.onclick = async () => {
        button.disabled = true;
        button.textContent = 'Loading…';
        n.failed = false;
        await expand([n], MORE_FEEDS);
        if (n.replies)
            button.replaceWith(replyList(n.replies, ctx));
        else {
            button.disabled = false;
            button.textContent = 'The replies can’t be loaded. Try again';
        }
    };
    return button;
}

function replyList(nodes: CommentNode[], ctx: ThreadContext): HTMLElement {
    return newHtml('ol', {class: 'fb-replies'}, nodes.map(n => commentItem(n, ctx)));
}

/** Whether a reply to a comment at `depth` is allowed: comments.maxDepth counts the levels of
 *  comments (1: only replies to the post). */
const canReply = (n: CommentNode, ctx: ThreadContext) => {
    const max = ctx.submissions?.policies?.comments?.maxDepth;
    return ctx.open && !!ctx.submissions?.policies?.comments && allowsComments(n.item) && (typeof max != 'number' || n.depth < max);
};

export function commentItem(n: CommentNode, ctx: ThreadContext): HTMLElement {
    if (isMention(n.item))
        return mention(n);
    const li = newHtml('li', {class: 'fb-comment', id: n.id});
    const box = addHtml(li, 'article', {class: 'fb-comment-box'});
    const toggle = newHtml('button', {type: 'button', class: 'fb-collapse', 'aria-expanded': 'true', 'aria-label': 'Collapse thread', title: 'Collapse thread'});
    const hidden = newHtml('span', {class: 'fb-collapsed-count'});
    addHtml(box, 'header', {class: 'fb-comment-meta'}, [toggle, ...authorParts(n.item), dot(), ...timeParts(n.item, ctx.permalink(n.id)), hidden]);
    // With the feed's rules, bare URLs are links only where they allow it; comment feeds without rules keep them as links.
    const rules = ctx.submissions?.policies?.comments;
    box.appendChild(commentBody(n.item, str(n.item.url) ?? n.feedUrl, rules ? rules.urlAutoLinking === true : true));

    const actions = addHtml(box, 'footer', {class: 'fb-comment-actions'});
    const reactions = reactionsBar(n.item, ctx.submissions);
    if (reactions)
        actions.appendChild(reactions);
    if (canReply(n, ctx))
        actions.appendChild(replyToggle('Reply', () => replyPanel(itemAddress(n.feedUrl, n.id), ctx.submissions, 'reply', ctx.host), () => actions));
    addHtml(actions, 'a', {class: 'fb-action', href: ctx.permalink(n.id)}, 'Link');
    const original = str(n.item.url);
    if (original && /^https?:\/\//i.test(original))
        addHtml(actions, 'a', {class: 'fb-action', href: original, target: '_blank', rel: 'noopener', title: 'The comment in its author’s feed'}, 'Original');

    if (n.replies?.length)
        li.appendChild(replyList(n.replies, ctx));
    else if (hasUnloaded(n) || n.failed)
        li.appendChild(moreButton(n, ctx));

    toggle.onclick = () => {
        const collapse = !li.classList.contains('fb-collapsed');
        li.classList.toggle('fb-collapsed', collapse);
        toggle.setAttribute('aria-expanded', String(!collapse));
        toggle.setAttribute('aria-label', collapse ? 'Expand thread' : 'Collapse thread');
        toggle.title = toggle.getAttribute('aria-label')!;
        const replies = n.replies ? countComments(n.replies) : replyTotal(n.item) ?? 0;
        hidden.textContent = collapse && replies ? ` (${repliesLabel(replies)} hidden)` : '';
    };
    return li;
}

/** The comments of a post, as a list of threads. */
export function commentTree(nodes: CommentNode[], ctx: ThreadContext): HTMLElement {
    return newHtml('ol', {class: 'fb-comments'}, nodes.map(n => commentItem(n, ctx)));
}
