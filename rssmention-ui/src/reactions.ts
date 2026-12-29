// The counts of reactions under posts and comments (_reactions), as the feed's policy (_submissions.policies.reactions)
// allows them. With one or two possible reactions, each is shown with its count; with more, the total and the three most
// frequent ones, and a click opens a popup with all of them, by count.
import { addHtml, newHtml } from '@lib/postviewer/src/dom';
import type { JsonFeedItem, Submissions } from './jsonfeed';

/** Reactions shown one by one, with their counts, up to this many possible ones; beyond, the total and the top ones. */
export const MAX_SHOWN_EACH = 2;
/** The most frequent reactions shown next to the total. */
export const TOP_REACTIONS = 3;

const segmenter = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const graphemes = (s: string) => Array.from(segmenter.segment(s), g => g.segment);

/** The reactions that the policy allows, in its order: one per grapheme cluster, without whitespace and repeats. */
export function allowedReactions(submissions: Submissions | undefined): string[] {
    const policy = submissions?.policies?.reactions;
    return typeof policy == 'string' ? [...new Set(graphemes(policy).filter(g => g.trim()))] : [];
}

/** An item's counts, in the feed's order, without what is no single emoji and count (the Reactions RFC: untrusted). */
export function itemReactions(item: JsonFeedItem): [string, number][] {
    const r = item._reactions;
    return r && typeof r == 'object' && !Array.isArray(r)
        ? Object.entries(r).filter((e): e is [string, number] => graphemes(e[0]).length == 1 && !!e[0].trim() && Number.isInteger(e[1]) && (e[1] as number) >= 1)
        : [];
}

const label = (emoji: string, n: number) => `${n.toLocaleString()} × ${emoji}`;

/** The popup: every reaction given, with its count, the most frequent first. */
function popup(counts: [string, number][]): HTMLDialogElement {
    const dialog = newHtml('dialog', {class: 'fb-reactions-popup', 'aria-label': 'Reactions'}) as HTMLDialogElement;
    addHtml(dialog, 'ul', {}, [...counts].sort((a, b) => b[1] - a[1]).map(([emoji, n]) =>
        newHtml('li', {'aria-label': label(emoji, n)}, [newHtml('span', {class: 'fb-reaction-emoji'}, emoji), newHtml('span', {class: 'fb-reaction-count'}, n.toLocaleString())])));
    return dialog;
}

/** The total and the top reactions, as a button that opens the popup. */
function summary(counts: [string, number][]): HTMLElement {
    const total = counts.reduce((sum, [, n]) => sum + n, 0);
    const wrap = newHtml('span', {class: 'fb-reactions'});
    const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, TOP_REACTIONS);
    const button = addHtml(wrap, 'button', {type: 'button', class: 'fb-reactions-summary', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
        title: 'Show all reactions', 'aria-label': `${total.toLocaleString()} ${total == 1 ? 'reaction' : 'reactions'}, show all`},
        [newHtml('span', {class: 'fb-reaction-emoji', 'aria-hidden': 'true'}, top.map(([emoji]) => emoji).join('')),
            newHtml('span', {class: 'fb-reaction-count', 'aria-hidden': 'true'}, total.toLocaleString())]);
    const dialog = wrap.appendChild(popup(counts));
    const close = () => {
        dialog.close();
        button.setAttribute('aria-expanded', 'false');
        document.removeEventListener('click', outside, true);
        document.removeEventListener('keydown', escape, true);
    };
    const outside = (e: Event) => !wrap.contains(e.target as Node) && close();
    const escape = (e: KeyboardEvent) => {
        if (e.key != 'Escape')
            return;
        e.preventDefault();
        close();
        button.focus();
    };
    button.onclick = () => {
        if (dialog.open)
            return close();
        dialog.show();
        button.setAttribute('aria-expanded', 'true');
        document.addEventListener('click', outside, true);
        document.addEventListener('keydown', escape, true);
    };
    return wrap;
}

/** The reactions to an item, for its actions row; undefined without any. `submissions`: the feed's, for its policy. */
export function reactionsBar(item: JsonFeedItem, submissions: Submissions | undefined): HTMLElement | undefined {
    const counts = itemReactions(item);
    if (!counts.length)
        return undefined;
    const possible = new Set([...allowedReactions(submissions), ...counts.map(([emoji]) => emoji)]).size;
    if (possible > MAX_SHOWN_EACH)
        return summary(counts);
    return newHtml('span', {class: 'fb-reactions'}, counts.map(([emoji, n]) =>
        newHtml('span', {class: 'fb-reaction', title: label(emoji, n), 'aria-label': label(emoji, n)},
            [newHtml('span', {class: 'fb-reaction-emoji', 'aria-hidden': 'true'}, emoji), newHtml('span', {class: 'fb-reaction-count', 'aria-hidden': 'true'}, n.toLocaleString())])));
}
