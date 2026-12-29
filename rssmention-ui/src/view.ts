// The page: the forum's header (banner, avatar, name, summary, links), the navigation (start page, boards, pages),
// the current page's panel, the theme selector and the footer.
import { addHtml, newHtml } from '@lib/postviewer/src/dom';
import { markImageBlocks } from '@lib/postviewer/src/image-blocks';
import { renderMarkdown } from '@lib/postviewer/src/markdown';
import { archivePanel, boardCard, boardRoute, latestPanel } from './board';
import { boardOf, type MarkdownFile, type Site } from './data';
import { postPanel, type PostContext } from './post';
import { href, type Route } from './router';

/** The forum's name: its title, its owner's name or the domain. */
export const siteName = (s: Site) => s.props.title || s.props.name || s.host;

export const siteSummary = (s: Site) => s.props.summary;

const listedPages = (s: Site) => s.pages.filter(p => !p.hidden);

/* ---------- Navigation ---------- */

interface Tab {
    route: Route;
    label: string;
}

/** The start page (unless it is the only board), the boards, the listed pages. */
export function tabsOf(s: Site): Tab[] {
    const home = s.boards.length != 1 || s.homepage ? [{route: {page: 'home'} as Route, label: s.boards.length > 1 ? 'Boards' : 'Home'}] : [];
    return [
        ...home,
        ...s.boards.map(b => ({route: boardRoute(b), label: b.title})),
        ...listedPages(s).map(p => ({route: {page: 'page', name: p.name} as Route, label: p.title})),
    ];
}

/** The start page is the list of boards; a forum with one board and no home page shows the board. */
export function resolveRoute(s: Site, route: Route): Route {
    if (route.page == 'home' && s.boards.length == 1 && !s.homepage)
        return boardRoute(s.boards[0]);
    return route;
}

const sameTab = (tab: Route, page: Route) =>
    tab.page == 'home' ? page.page == 'home'
    : tab.page == 'board' ? (page.page == 'board' || page.page == 'post') && page.board == tab.board
    : tab.page == 'page' && page.page == 'page' && page.name == tab.name;

function tabBar(s: Site, current: Route): HTMLElement {
    const nav = newHtml('nav', {class: 'fb-tabs', 'aria-label': 'Sections'});
    const tabs = tabsOf(s);
    if (tabs.length < 2)
        nav.hidden = true;
    for (const t of tabs)
        addHtml(nav, 'a', {class: 'fb-tab', href: href(t.route), 'data-keep-scroll': '', 'aria-current': sameTab(t.route, current) ? 'page' : undefined}, t.label);
    return nav;
}

/* ---------- Header ---------- */

function header(s: Site): HTMLElement {
    const top = newHtml('header', {class: 'fb-header'});
    if (s.props.banner)
        addHtml(top, 'div', {class: 'fb-banner'}, newHtml('img', {src: s.props.banner, alt: ''}));
    const head = addHtml(top, 'div', {class: 'fb-head'});
    if (s.props.avatar)
        addHtml(head, 'div', {class: 'fb-avatar'}, newHtml('img', {src: s.props.avatar, alt: ''}));
    const id = addHtml(head, 'div', {class: 'fb-id'});
    addHtml(id, 'h1', {class: 'fb-name'}, newHtml('a', {href: href({page: 'home'})}, siteName(s)));
    const summary = siteSummary(s);
    if (summary)
        addHtml(id, 'p', {class: 'fb-summary'}, summary);
    if (s.links.length)
        addHtml(id, 'ul', {class: 'fb-links'}, s.links.map(l => newHtml('li', {class: `fb-link fb-link-${l.kind}`}, [
            l.label ? newHtml('span', {class: 'fb-link-label'}, l.label + ': ') : '',
            newHtml('a', {href: l.url, rel: 'noopener', target: '_blank'}, l.text),
        ])));
    return top;
}

/* ---------- Markdown ---------- */

/** The forum's own Markdown (home page, pages, footer) as DOM. Links to the forum open in place, and
 *  links to the Markdown file of a page go to that page. */
export function siteMarkdown(s: Site, markdown: string, base: string): DocumentFragment {
    const fragment = renderMarkdown(markdown, base);
    markImageBlocks(fragment);
    fragment.querySelectorAll<HTMLAnchorElement>('a[href]').forEach(a => {
        let url: URL;
        try {
            url = new URL(a.getAttribute('href')!, base);
        } catch {
            return;
        }
        if (url.origin != s.origin)
            return;
        a.removeAttribute('target');
        a.removeAttribute('rel');
        const page = s.pages.find(p => p.url == url.href.replace(/#.*$/, ''));
        if (page)
            a.href = href({page: 'page', name: page.name}, url.hash);
        else if (s.homepage?.url == url.href.replace(/#.*$/, ''))
            a.href = href({page: 'home'}, url.hash);
    });
    return fragment;
}

/* ---------- Panels ---------- */

function homePanel(s: Site): HTMLElement {
    const panel = newHtml('section', {class: 'fb-home'});
    if (s.homepage?.markdown.trim())
        addHtml(panel, 'div', {class: 'fb-homepage fb-md'}, siteMarkdown(s, s.homepage.markdown, s.homepage.url));
    if (s.boards.length) {
        addHtml(panel, 'h2', {class: 'fb-section-title'}, s.boards.length == 1 ? 'Board' : 'Boards');
        addHtml(panel, 'ul', {class: 'fb-board-cards'}, s.boards.map(boardCard));
    }
    return panel;
}

function pagePanel(s: Site, page: MarkdownFile): HTMLElement {
    const panel = newHtml('section', {class: 'fb-page fb-md'});
    panel.appendChild(page.markdown.trim() ? siteMarkdown(s, page.markdown, page.url) : newHtml('p', {class: 'fb-empty'}, 'This page is empty.'));
    return panel;
}

function notFound(): HTMLElement {
    return newHtml('section', {class: 'fb-notfound'}, [
        newHtml('h2', {}, 'Page not found'),
        newHtml('p', {}, ['This page doesn’t exist (any more). ', newHtml('a', {href: href({page: 'home'})}, 'Go to the start page'), '.']),
    ]);
}

function nothing(s: Site): HTMLElement {
    return newHtml('section', {class: 'fb-notfound'}, [
        newHtml('h2', {}, 'No boards yet'),
        newHtml('p', {}, `${s.host} lists no boards. rssmention-ui shows the JSON Feeds that /.well-known/host-meta.json links with the relation https://bigwide.net/ns/feed.`),
    ]);
}

const outside = (url: string, text: string) => newHtml('a', {href: url, target: '_blank', rel: 'noopener'}, text);

/** What this site is, and how to take part: the web interface only shows the forum, writing needs a client. */
function aboutForum(): HTMLElement {
    return newHtml('div', {class: 'fb-about'}, [
        newHtml('p', {}, ['This is a ', outside('https://bigwide.net/', 'Big Wide'), ' forum, running on ',
            outside('https://bigwide.net/software/rssmention/', 'rssmention'), '. Its boards are feeds that you can follow in any feed reader.']),
        newHtml('p', {}, ['This website is for reading only. To post, comment or react, you need an app that supports Big Wide. So far, the only one is ',
            outside('https://downread.com/', 'Downread'), '.']),
    ]);
}

export function footer(s: Site): HTMLElement {
    const foot = newHtml('footer', {class: 'fb-footer'});
    if (s.footer?.markdown.trim())
        addHtml(foot, 'div', {class: 'fb-footer-text fb-md'}, siteMarkdown(s, s.footer.markdown, s.footer.url));
    foot.appendChild(aboutForum());
    if (s.boards.length)
        addHtml(foot, 'p', {}, ['Feeds: ', ...s.boards.flatMap((b, i) => [i ? ', ' : '',
            newHtml('a', {href: b.url, type: 'application/feed+json', target: '_blank', rel: 'noopener'}, b.title)])]);
    return foot;
}

/* ---------- Page ---------- */

/** Renders a page into `app`. `ready` is called when the panel is complete, also its asynchronous
 *  parts (archives, comments). `setTitle` gets the document title, also later (a post's title is
 *  known once it is loaded). `themeSelector` goes between the panel and the footer. */
export function renderPage(app: HTMLElement, s: Site, requested: Route, ctx: PostContext, ready: (panel: HTMLElement) => void,
                           setTitle: (title: string) => void, themeSelector?: HTMLElement): void {
    const route = resolveRoute(s, requested);
    const name = siteName(s);
    const board = route.page == 'board' || route.page == 'post' ? boardOf(s, route.board) : undefined;
    let panel: HTMLElement;
    let title = name;
    const done = () => setTimeout(() => ready(panel));
    if (route.page == 'post' && board) {
        title = `${board.title} · ${name}`;
        panel = postPanel(board, route.post, route.archive, ctx, ready, t => setTitle(`${t} · ${name}`));
    } else if (route.page == 'board' && board && route.archive != undefined) {
        panel = archivePanel(s, board, route.archive, ready);
        title = `${board.title}, page ${route.archive} · ${name}`;
    } else if (route.page == 'board' && board) {
        panel = latestPanel(s, board, ready);
        title = `${board.title} · ${name}`;
    } else if (route.page == 'page' && s.pages.some(p => p.name == route.name)) {
        const page = s.pages.find(p => p.name == route.name)!;
        panel = pagePanel(s, page);
        title = `${page.title} · ${name}`;
        done();
    } else if (route.page == 'home') {
        panel = s.boards.length || s.homepage ? homePanel(s) : nothing(s);
        done();
    } else {
        panel = notFound();
        title = `Page not found · ${name}`;
        done();
    }
    setTitle(title);
    const main = newHtml('main', {id: 'fb-main', class: 'fb-main', tabindex: '-1'}, panel);
    app.replaceChildren(...[header(s), tabBar(s, route), main, themeSelector, footer(s)].filter((e): e is HTMLElement => !!e));
}

