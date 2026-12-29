// A board: its posts as a list of threads (title or excerpt, author, time, number of comments), from
// the feed file (the newest) or one of its JSON Feed archives, with Older/Newer links between them.
import { addHtml, newHtml } from '@lib/postviewer/src/dom';
import { loadArchive, type Board, type Site } from './data';
import { authorParts, timeParts } from './comments';
import { excerpt, itemDate, itemId, itemText, replyTotal, str, type JsonFeed, type JsonFeedItem } from './jsonfeed';
import { replyPanel, replyToggle } from './reply';
import { href, type Route } from './router';
import { followButton } from './follow';

/** How many archives "Older posts" looks through for the first post the feed file doesn't have. */
const MAX_ARCHIVE_LOOKUPS = 4;
const EXCERPT_TITLED = 220;
const EXCERPT_UNTITLED = 140;

export const boardRoute = (board: Board, archive?: number): Route => ({page: 'board', board: board.name, archive});

/** The post's page; `archive`: the archive that holds it, if it isn't in the feed file. */
export const postRoute = (board: Board, id: string, archive?: number): Route => ({page: 'post', board: board.name, post: id, archive});

const commentsLabel = (n: number) => n == 1 ? '1 comment' : `${n.toLocaleString()} comments`;

/** Newest first, as JSON Feed Archives feed files are; archives may be in any order. */
export function newestFirst(items: JsonFeedItem[]): JsonFeedItem[] {
    const time = (i: JsonFeedItem) => itemDate(i)?.getTime();
    return items.every(i => time(i) != undefined) ? [...items].sort((a, b) => time(b)! - time(a)!) : items;
}

/** The headline of a post: its title, else the start of its text. */
export function headline(item: JsonFeedItem): {text: string, titled: boolean} {
    const title = str(item.title);
    return title ? {text: title, titled: true} : {text: excerpt(itemText(item), EXCERPT_UNTITLED) || 'Untitled post', titled: false};
}

function threadRow(item: JsonFeedItem, board: Board, archive: number | undefined): HTMLElement | undefined {
    const id = itemId(item);
    if (!id)
        return undefined;
    const link = href(postRoute(board, id, archive));
    const {text, titled} = headline(item);
    const li = newHtml('li', {class: 'fb-thread', id});
    const main = addHtml(li, 'div', {class: 'fb-thread-main'});
    addHtml(main, 'h3', {class: titled ? 'fb-thread-title' : 'fb-thread-title fb-untitled'}, newHtml('a', {href: link}, text));
    const rest = titled ? excerpt(itemText(item), EXCERPT_TITLED) : '';
    if (rest)
        addHtml(main, 'p', {class: 'fb-thread-excerpt'}, rest);
    addHtml(main, 'div', {class: 'fb-thread-meta'}, [...authorParts(item), ...timeParts(item).flatMap(t => [newHtml('span', {class: 'fb-dot', 'aria-hidden': 'true'}, '·'), t])]);
    const total = replyTotal(item) ?? 0;
    addHtml(li, 'a', {class: total ? 'fb-thread-count' : 'fb-thread-count fb-zero', href: link + '#comments', 'aria-label': commentsLabel(total)},
        [newHtml('span', {class: 'fb-count-n'}, total.toLocaleString()), newHtml('span', {class: 'fb-count-label'}, total == 1 ? 'comment' : 'comments')]);
    return li;
}

function threadList(items: JsonFeedItem[], board: Board, archive: number | undefined): HTMLElement {
    return newHtml('ol', {class: 'fb-threads'}, newestFirst(items).map(i => threadRow(i, board, archive)).filter((r): r is HTMLElement => !!r));
}

const empty = (text: string) => newHtml('p', {class: 'fb-empty'}, text);

const formatDate = (d: Date) => d.toLocaleDateString(document.documentElement.lang || undefined, {month: 'short', day: 'numeric', year: 'numeric'});

/** "Mar 2 – Apr 10, 2026": the dates of an archive's posts. */
export function dateRange(items: JsonFeedItem[]): string | undefined {
    const dates = items.map(itemDate).filter((d): d is Date => !!d).sort((a, b) => a.getTime() - b.getTime());
    if (!dates.length)
        return undefined;
    const [first, last] = [formatDate(dates[0]), formatDate(dates[dates.length - 1])];
    return first == last ? first : `${first} – ${last}`;
}

const pager = (links: (HTMLElement | undefined)[]) =>
    newHtml('nav', {class: 'fb-pager', 'aria-label': 'Pages'}, links.filter((l): l is HTMLElement => !!l));

const pageLink = (route: Route, text: string, cls: string) => newHtml('a', {class: `fb-pager-link ${cls}`, href: href(route)}, text);

/** The newest archive with a post that the feed file doesn't have: where "Older posts" goes. */
async function olderArchive(board: Board): Promise<number | undefined> {
    const shown = new Set(board.json!.items.map(itemId));
    const {newest, template} = board.archives!;
    const oldest = template ? 0 : newest;
    for (let n = newest; n >= oldest && n > newest - MAX_ARCHIVE_LOOKUPS; n--) {
        const archive = await loadArchive(board, n);
        if (archive?.items.some(i => !shown.has(itemId(i))))
            return n;
    }
    return template && newest - MAX_ARCHIVE_LOOKUPS >= 0 ? newest - MAX_ARCHIVE_LOOKUPS : undefined;
}

/** The board's head: title, description, Follow and New post. */
function boardHead(site: Site, board: Board): HTMLElement {
    const head = newHtml('header', {class: 'fb-board-head'});
    const text = addHtml(head, 'div', {class: 'fb-board-text'});
    addHtml(text, 'h2', {class: 'fb-board-title'}, newHtml('a', {href: href(boardRoute(board))}, board.title));
    const description = str(board.json?.description);
    if (description)
        addHtml(text, 'p', {class: 'fb-board-desc'}, description);
    const actions = addHtml(head, 'div', {class: 'fb-board-actions'});
    const submissions = board.json?._submissions;
    if (submissions?.policies?.posts)
        actions.appendChild(replyToggle('New post', () => replyPanel(board.url, submissions, 'post', site.host), () => head, 'fb-btn'));
    // Both formats: the dialog shows the JSON Feed and offers the RSS version.
    actions.appendChild(followButton({title: board.title, jsonUrl: board.url, rssUrl: board.rssUrl, meta: site.props.title ?? site.host, site: site.host, iconUrl: board.json?.icon}));
    return head;
}

/** The newest posts of a board. Calls `ready` once the panel is complete (the "Older posts" link is
 *  found after the archives were looked at). */
export function latestPanel(site: Site, board: Board, ready: (panel: HTMLElement) => void): HTMLElement {
    const panel = newHtml('section', {class: 'fb-board'});
    panel.appendChild(boardHead(site, board));
    if (!board.json) {
        panel.appendChild(empty('This board can’t be loaded right now.'));
        setTimeout(() => ready(panel));
        return panel;
    }
    panel.appendChild(board.json.items.length ? threadList(board.json.items, board, undefined) : empty('No posts yet.'));
    if (board.archives)
        olderArchive(board).then(n => {
            if (n != undefined)
                panel.appendChild(pager([undefined, pageLink(boardRoute(board, n), 'Older posts →', 'fb-older')]));
            ready(panel);
        });
    else
        setTimeout(() => ready(panel));
    return panel;
}

/** Archive `n` of a board. Calls `ready` once it is loaded and shown. */
export function archivePanel(site: Site, board: Board, n: number, ready: (panel: HTMLElement) => void): HTMLElement {
    const panel = newHtml('section', {class: 'fb-board fb-archive', 'aria-busy': 'true'});
    panel.appendChild(boardHead(site, board));
    const archiveHead = addHtml(panel, 'header', {class: 'fb-archive-head'}, [newHtml('div', {class: 'fb-kicker'}, 'Archive'), newHtml('h3', {}, `Page ${n}`)]);
    const loading = addHtml(panel, 'p', {class: 'fb-empty'}, 'Loading…');
    const show = (archive: JsonFeed | undefined) => {
        loading.remove();
        panel.removeAttribute('aria-busy');
        const newest = board.archives?.newest ?? -1;
        if (!archive)
            panel.appendChild(empty(n > newest ? 'This archive page doesn’t exist.' : 'This archive page can’t be loaded.'));
        else {
            const range = dateRange(archive.items);
            if (range)
                addHtml(archiveHead, 'p', {class: 'fb-archive-dates'}, range);
            panel.appendChild(archive.items.length ? threadList(archive.items, board, n) : empty('This archive page has no posts.'));
        }
        // Archives are numbered from 0, the oldest (JSON Feed Archives); each number exists up to the newest.
        const older = n > 0 && n <= newest && board.archives?.template ? n - 1 : undefined;
        panel.appendChild(pager([
            n < newest ? pageLink(boardRoute(board, n + 1), '← Newer posts', 'fb-newer') : pageLink(boardRoute(board), '← Latest posts', 'fb-newer'),
            older != undefined ? pageLink(boardRoute(board, older), 'Older posts →', 'fb-older') : undefined,
        ]));
        ready(panel);
    };
    if (board.archives && n <= board.archives.newest)
        loadArchive(board, n).then(show);
    else
        setTimeout(() => show(undefined));
    return panel;
}

/** A board on the start page: title, description, and its newest post. */
export function boardCard(board: Board): HTMLElement {
    const li = newHtml('li', {class: 'fb-board-card'});
    const main = addHtml(li, 'div', {class: 'fb-board-card-main'});
    addHtml(main, 'h3', {class: 'fb-board-card-title'}, newHtml('a', {href: href(boardRoute(board))}, board.title));
    const description = str(board.json?.description);
    if (description)
        addHtml(main, 'p', {class: 'fb-board-card-desc'}, description);
    const latest = board.json && newestFirst(board.json.items)[0];
    const id = latest && itemId(latest);
    if (latest && id)
        addHtml(main, 'p', {class: 'fb-board-card-latest'}, [newHtml('span', {class: 'fb-kicker'}, 'Latest'), ' ',
            newHtml('a', {href: href(postRoute(board, id))}, headline(latest).text), ' ', ...timeParts(latest)]);
    else if (!board.json)
        addHtml(main, 'p', {class: 'fb-board-card-latest'}, 'Can’t be loaded right now.');
    else
        addHtml(main, 'p', {class: 'fb-board-card-latest'}, 'No posts yet.');
    return li;
}
