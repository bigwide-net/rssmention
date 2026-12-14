// rssmention-ui: a single-page website for a rssmention forum. index.html loads this script, which reads
// the forum's host-meta.json and its boards' feeds (data.ts) and renders the page for the URL
// (router.ts, view.ts). See README.md.
import { initFollow } from '@lib/follow/src/follow';
import { loadSite, type Site } from './data';
import { followDialog } from './follow';
import { installKeys } from './keys';
import { createConsent, hydrateEmbeds, type PostContext } from './post';
import { detectUrlStyle, startRouter, type Route } from './router';
import { applyThemeColor, hasTheme, themeSelector } from './themes';
import { renderPage, siteSummary } from './view';

function setMeta(name: string, content: string | undefined): void {
    let meta = document.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
    if (!content)
        return meta?.remove();
    meta ??= document.head.appendChild(Object.assign(document.createElement('meta'), {name}));
    meta.content = content;
}

/** What the forum's properties change outside the page body. */
function applySite(s: Site): void {
    if (s.props.language)
        document.documentElement.lang = s.props.language;
    // A theme color only applies without a theme.
    applyThemeColor(s, !hasTheme());
    setMeta('description', siteSummary(s));
    if (s.props.avatar)
        document.head.appendChild(Object.assign(document.createElement('link'), {rel: 'icon', href: s.props.avatar}));
    // Feed autodiscovery: the boards.
    for (const b of s.boards)
        document.head.appendChild(Object.assign(document.createElement('link'), {rel: 'alternate', type: 'application/feed+json', href: b.url, title: b.title}));
}

/** Scrolls to the element of the #fragment (a comment, #comments) and marks it. */
function showTarget(hash: string): boolean {
    let id = hash.slice(1);
    try {
        id = decodeURIComponent(id);
    } catch { /* as is */ }
    const target = id ? document.getElementById(id) : null;
    document.querySelectorAll('.fb-target').forEach(e => e.classList.remove('fb-target'));
    if (!target)
        return false;
    target.classList.add('fb-target');
    // A comment inside a collapsed thread: open the threads around it.
    for (let e = target.parentElement?.closest('.fb-collapsed'); e; e = e.parentElement?.closest('.fb-collapsed'))
        (e.querySelector(':scope > .fb-comment-box .fb-collapse') as HTMLElement | null)?.click();
    target.scrollIntoView({block: 'start'});
    return true;
}

async function start(): Promise<void> {
    const app = document.getElementById('fb-app')!;
    const [site, style] = await Promise.all([loadSite(), detectUrlStyle(location.pathname)]);
    applySite(site);
    const selector = site.config.themeSelector ? await themeSelector(site) : undefined;
    initFollow();
    document.body.appendChild(followDialog());
    installKeys();

    const ctx: PostContext = {site, consent: createConsent(site.config.embeds)};
    let shown = '';
    startRouter(style, (route: Route, hash: string, how, keepScroll) => {
        // Only the #fragment changed: same page, another comment.
        const key = location.pathname + location.search;
        if (key == shown && how == 'pop') {
            showTarget(hash);
            return;
        }
        shown = key;
        // Back/Forward: where the page was; a tab: where it is now; any other link: the top.
        const scroll = how == 'pop' ? history.state?.scroll : keepScroll ? scrollY : 0;
        renderPage(app, site, route, ctx, panel => {
            hydrateEmbeds(panel, ctx.consent);
            if (!showTarget(hash) && how == 'pop' && typeof scroll == 'number')
                scrollTo(0, scroll);
        }, title => document.title = title, selector);
        document.body.dataset.state = 'ready';
        if (!hash)
            scrollTo(0, typeof scroll == 'number' ? scroll : 0);
        if (how == 'push')
            document.getElementById('fb-main')?.focus({preventScroll: true});
    });
}

start().catch(e => {
    console.error('rssmention-ui:', e);
    document.body.dataset.state = 'error';
    const app = document.getElementById('fb-app');
    if (app)
        app.textContent = 'This page could not be loaded.';
});
