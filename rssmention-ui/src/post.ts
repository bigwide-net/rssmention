// A post's page: the post (postviewer's card), its actions, and the comment tree (comments.ts).
import type { EmbedConsentApi } from '@lib/postviewer/src/embed-consent';
import { addHtml, newHtml } from '@lib/postviewer/src/dom';
import { loadExternalScripts } from '@lib/postviewer/src/external-scripts';
import { markImageBlocks } from '@lib/postviewer/src/image-blocks';
import { createPostParts } from '@lib/postviewer/src/post-card';
import type { EmbedService } from '@lib/postviewer/src/types';
import { boardRoute, headline, postRoute } from './board';
import { commentTree, countComments, loadTree, type ThreadContext } from './comments';
import { loadArchive, type Board, type Config, type Site } from './data';
import { allowsComments, attachmentDetails, embedScripts, fileName, itemAttachments, itemComments, itemId, itemTags, replyTotal, toPost, type JsonFeedItem } from './jsonfeed';
import { reactionsBar } from './reactions';
import { itemAddress, replyPanel, replyToggle } from './reply';
import { href } from './router';

/** How many archives a post page looks through for a post that isn't in the feed file and whose
 *  link doesn't name its archive. */
const MAX_ARCHIVE_SEARCH = 6;

/* ---------- Embeds ---------- */

const CONSENT_KEY = 'rssmention-ui.embeds';

/** Where the visitor's consent to embeds lives, by rssmention-ui-config.json: 'on' allows all,
 *  'consent' asks per service and remembers the answer in localStorage, 'off' allows nothing. */
export function createConsent(embeds: Config['embeds']): EmbedConsentApi {
    if (embeds == 'on')
        return {isAllowed: () => true, grant: () => {}};
    if (embeds == 'off')
        return {isAllowed: () => false, grant: () => {}};
    const read = (): EmbedService[] => {
        try {
            const v = JSON.parse(localStorage.getItem(CONSENT_KEY) ?? '[]');
            return Array.isArray(v) ? v : [];
        } catch {
            return [];
        }
    };
    const session = new Set<EmbedService>(read());
    return {
        isAllowed: s => session.has(s),
        grant: s => {
            session.add(s);
            try {
                localStorage.setItem(CONSENT_KEY, JSON.stringify([...session]));
            } catch { /* allowed for this page view only */ }
        },
    };
}

/** embeds: 'off': the gated embeds lose their players and overlays; embedded posts stay plain quotes. */
function stripEmbeds(root: ParentNode): void {
    root.querySelectorAll('.embedGate').forEach(gate => {
        gate.querySelectorAll('.embedGateOverlay, iframe').forEach(e => e.remove());
        gate.replaceWith(...Array.from(gate.childNodes));
    });
}

/** Loads the vendor scripts of the allowed embeds in `root` (which must be in the document). */
export function hydrateEmbeds(root: HTMLElement, consent: EmbedConsentApi): void {
    loadExternalScripts(embedScripts(root.innerHTML), root, consent.isAllowed);
}

/* ---------- The post ---------- */

export interface PostContext {
    site: Site;
    consent: EmbedConsentApi;
}

const downloadLink = (url: string, text: string) => newHtml('a', {href: url, download: '', target: '_blank', rel: 'noopener'}, text);

/** Under the player: the enclosure's details and a download link; the other attachments as a list. */
function addAttachments(parts: HTMLElement[], item: JsonFeedItem, imageUrl: string | undefined): void {
    // Attachments come from other feeds too (external boards): only web addresses become links.
    const all = itemAttachments(item).filter(a => /^https?:\/\//i.test(a.url ?? ''));
    const player = parts.findIndex(p => p.classList.contains('postMedia'));
    const played = player >= 0 ? all.find(a => a.url == parts[player].querySelector('audio, video')?.getAttribute('src')) : undefined;
    if (played)
        parts.splice(player + 1, 0, newHtml('p', {class: 'fb-media-info'},
            [...attachmentDetails(played).flatMap(d => [newHtml('span', {}, d), ' · ']), downloadLink(played.url!, 'Download')]));
    const others = all.filter(a => a != played && a.url != imageUrl);
    if (!others.length)
        return;
    const list = newHtml('ul', {class: 'fb-attachments', 'aria-label': 'Attachments'}, others.map(a => {
        const details = attachmentDetails(a);
        return newHtml('li', {}, [downloadLink(a.url!, a.title?.trim() || fileName(a.url!)),
            ...details.length ? [newHtml('span', {class: 'fb-attachment-details'}, details.join(' · '))] : []]);
    }));
    const body = parts.findIndex(p => p.classList.contains('postBody'));
    parts.splice(body >= 0 ? body + 1 : parts.length, 0, list);
}

/** Where the post is: the feed file, the archive the link names, or (searched) a recent archive. */
export async function findPost(board: Board, id: string, archive?: number): Promise<{item: JsonFeedItem, archive?: number} | undefined> {
    const find = (items: JsonFeedItem[] | undefined) => items?.find(i => itemId(i) == id);
    if (archive != undefined) {
        const item = find((await loadArchive(board, archive))?.items);
        if (item)
            return {item, archive};
    }
    const current = find(board.json?.items);
    if (current)
        return {item: current};
    const newest = board.archives?.newest;
    if (newest == undefined)
        return undefined;
    for (let n = newest; n >= 0 && n > newest - MAX_ARCHIVE_SEARCH; n--) {
        if (n == archive)
            continue;
        const item = find((await loadArchive(board, n))?.items);
        if (item)
            return {item, archive: n};
    }
    return undefined;
}

function postCard(item: JsonFeedItem, board: Board, archive: number | undefined, ctx: PostContext): HTMLElement {
    const post = toPost(item, board.url);
    const id = itemId(item)!;
    const parts = createPostParts(post, {feedName: board.title, feedHref: href(boardRoute(board)), consent: ctx.consent});
    addAttachments(parts, item, post.imageUrl);
    const tags = itemTags(item);
    if (tags.length)
        parts.push(newHtml('ul', {class: 'fb-tags', 'aria-label': 'Tags'}, tags.map(t => newHtml('li', {}, t))));

    const actions = newHtml('div', {class: 'fb-post-actions'});
    const submissions = board.json?._submissions;
    const reactions = reactionsBar(item, submissions);
    if (reactions)
        actions.appendChild(reactions);
    if (submissions?.policies?.comments && allowsComments(item))
        actions.appendChild(replyToggle('Reply', () => replyPanel(itemAddress(board.url, id), submissions, 'reply', ctx.site.host), () => actions));
    addHtml(actions, 'a', {class: 'fb-action', href: href(postRoute(board, id, archive))}, 'Link');
    if (post.link && /^https?:\/\//i.test(post.link))
        addHtml(actions, 'a', {class: 'fb-action', href: post.link, target: '_blank', rel: 'noopener', title: 'The post in its author’s feed'}, 'Original');
    const comments = itemComments(item).feedUrl;
    if (comments)
        addHtml(actions, 'a', {class: 'fb-action fb-action-feed', href: comments, target: '_blank', rel: 'noopener', type: 'application/feed+json',
            title: 'The comments as a feed, for your reader'}, 'Comments feed');
    parts.push(actions);

    const card = newHtml('article', {class: 'postCard fb-post', id: 'post'}, parts);
    markImageBlocks(card);
    if (ctx.site.config.embeds == 'off')
        stripEmbeds(card);
    return card;
}

function breadcrumbs(site: Site, board: Board, archive: number | undefined): HTMLElement {
    const items = [
        newHtml('a', {href: href({page: 'home'})}, site.props.title ?? site.props.name ?? site.host),
        newHtml('a', {href: href(boardRoute(board))}, board.title),
        ...archive != undefined ? [newHtml('a', {href: href(boardRoute(board, archive))}, `Page ${archive}`)] : [],
    ];
    return newHtml('nav', {class: 'fb-crumbs', 'aria-label': 'Breadcrumbs'}, newHtml('ol', {}, items.map(a => newHtml('li', {}, a))));
}

/** The comments section: loaded after the post is shown. */
function commentsSection(site: Site, item: JsonFeedItem, board: Board, archive: number | undefined, ready: () => void): HTMLElement {
    const id = itemId(item)!;
    const section = newHtml('section', {class: 'fb-comments-section', id: 'comments', 'aria-busy': 'true'});
    const known = replyTotal(item);
    const expected = known ?? 0;
    const heading = addHtml(section, 'h2', {class: 'fb-comments-title'}, expected == 1 ? '1 comment' : `${expected.toLocaleString()} comments`);
    const open = allowsComments(item) && !!board.json?._submissions?.policies?.comments;
    if (!allowsComments(item))
        addHtml(section, 'p', {class: 'fb-closed'}, 'Comments are closed.');
    const feedUrl = itemComments(item).feedUrl;
    const done = () => {
        section.removeAttribute('aria-busy');
        ready();
    };
    // Without a count (other feeds than rssmention's), the feed tells.
    if (!feedUrl || known == 0) {
        if (open)
            addHtml(section, 'p', {class: 'fb-empty'}, 'No comments yet.');
        setTimeout(done);
        return section;
    }
    const loading = addHtml(section, 'p', {class: 'fb-empty'}, 'Loading comments…');
    const ctx: ThreadContext = {submissions: board.json?._submissions, host: site.host, open, permalink: c => href(postRoute(board, id, archive), '#' + encodeURIComponent(c))};
    loadTree(feedUrl).then(tree => {
        loading.remove();
        if (!tree)
            addHtml(section, 'p', {class: 'fb-empty'}, 'The comments can’t be loaded right now.');
        else {
            // Comment feeds give only their direct replies; the post's total counts all levels.
            const n = Math.max(expected, countComments(tree));
            heading.textContent = n == 1 ? '1 comment' : `${n.toLocaleString()} comments`;
            section.appendChild(tree.length ? commentTree(tree, ctx) : newHtml('p', {class: 'fb-empty'}, 'No comments yet.'));
        }
        done();
    });
    return section;
}

/** A post's page. `ready` is called once the post and the comments (as far as they are loaded at
 *  first) are shown. Returns the page's title once the post is found. */
export function postPanel(board: Board, id: string, archive: number | undefined, ctx: PostContext,
                          ready: (panel: HTMLElement) => void, setTitle: (title: string) => void): HTMLElement {
    const panel = newHtml('section', {class: 'fb-post-page', 'aria-busy': 'true'});
    panel.appendChild(breadcrumbs(ctx.site, board, archive));
    const loading = addHtml(panel, 'p', {class: 'fb-empty'}, 'Loading…');
    findPost(board, id, archive).then(found => {
        loading.remove();
        panel.removeAttribute('aria-busy');
        if (!found) {
            panel.appendChild(newHtml('div', {class: 'fb-notfound'}, [newHtml('h2', {}, 'Post not found'),
                newHtml('p', {}, ['This post doesn’t exist (any more), or it is in an older archive of ', newHtml('a', {href: href(boardRoute(board))}, board.title), '.'])]));
            return setTimeout(() => ready(panel));
        }
        const {item} = found;
        if (found.archive != archive)
            panel.replaceChild(breadcrumbs(ctx.site, board, found.archive), panel.firstChild!);
        setTitle(headline(item).text);
        panel.appendChild(postCard(item, board, found.archive, ctx));
        panel.appendChild(commentsSection(ctx.site, item, board, found.archive, () => ready(panel)));
    });
    return panel;
}
