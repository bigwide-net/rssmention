// Keyboard navigation, like in feed readers: j or n goes to the next item, k or p to the previous one;
// on a board the threads, on a post's page the post and the top-level comments. The item is scrolled
// to the top and marked (fb-current).

const STEP: Record<string, number> = {j: 1, n: 1, k: -1, p: -1};
/** The items' scroll-margin-top (rssmention-ui.css). */
const TOP = 16;
export const KEY_ITEMS = '.fb-threads > .fb-thread, .fb-post, .fb-comments > .fb-comment';

/** Whether the key press belongs to something else: a field, a shortcut, an open dialog. */
function ignored(e: KeyboardEvent): boolean {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing)
        return true;
    const target = e.target instanceof Element ? e.target : null;
    return !!target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') || !!document.querySelector('dialog[open]');
}

const visible = (e: Element) => {
    const r = e.getBoundingClientRect();
    return r.bottom > 0 && r.top < innerHeight;
};

/** The item to go to from the current one (the marked one while it's visible, else by the scroll
 *  position), or undefined at either end. */
export function stepTarget(items: HTMLElement[], step: number): HTMLElement | undefined {
    const current = items.findIndex(c => c.classList.contains('fb-current'));
    if (current >= 0 && visible(items[current]))
        return items[current + step];
    const tops = items.map(c => c.getBoundingClientRect().top - TOP);
    if (step > 0)
        return items.find((_, i) => tops[i] > 1);
    for (let i = items.length - 1; i >= 0; i--)
        if (tops[i] < -1)
            return items[i];
    return undefined;
}

export function installKeys(): void {
    addEventListener('keydown', e => {
        const step = STEP[e.key];
        if (!step || ignored(e))
            return;
        const items = [...document.querySelectorAll<HTMLElement>(KEY_ITEMS)];
        if (!items.length)
            return;
        e.preventDefault();
        const item = stepTarget(items, step);
        if (!item)
            // Past the last item: the end of the page (the pager); before the first: the top.
            return scrollTo(0, step > 0 ? document.documentElement.scrollHeight : 0);
        items.forEach(c => c.classList.toggle('fb-current', c == item));
        item.tabIndex = -1;
        item.focus({preventScroll: true});
        item.scrollIntoView({block: 'start'});
    });
}
