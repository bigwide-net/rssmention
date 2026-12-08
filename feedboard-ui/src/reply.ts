// "Reply" and "New post": feedboard takes posts and comments as items of the author's own feed plus a
// webmention (RFC-4). Readers that support feedboard do that for their users, so the panel recommends
// one, with the forum's @host. Behind "Technical details": what any feed needs, the address to reply to
// (inReplyTo and the webmention's target), the "In reply to …" line for readers without inReplyTo and
// the endpoint, each with a Copy button.
import { addHtml, newHtml } from '@lib/postviewer/src/dom';
import { escapeHtml, REPLY_FALLBACK_CLASS, type Submissions } from './jsonfeed';

export const RFC4_URL = 'https://github.com/bigwide-net/RFCs/blob/main/RFC-4-Feed-Submissions.md';

/** A guid in a URL fragment, encoded as feedboard does (lib/urls.ts encodeGuid). */
export const encodeGuid = (guid: string) => encodeURI(guid).replace(/#/g, '%23');

/** The address of an item in a feed: the feed's URL + #guid. */
export const itemAddress = (feedUrl: string, id: string) => `${feedUrl.replace(/#.*$/, '')}#${encodeGuid(id)}`;

async function copy(text: string, button: HTMLButtonElement, input: HTMLInputElement): Promise<void> {
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        input.select();
        document.execCommand?.('copy');
    }
    button.textContent = 'Copied';
    setTimeout(() => button.textContent = 'Copy', 1500);
}

function copyRow(label: string, value: string): HTMLElement {
    const row = newHtml('div', {class: 'fb-copy'});
    const id = 'fb-copy-' + Math.random().toString(36).slice(2, 9);
    addHtml(row, 'label', {class: 'fb-kicker', for: id}, label);
    const box = addHtml(row, 'div', {class: 'fb-copy-box'});
    const input = addHtml(box, 'input', {id, type: 'text', readonly: '', spellcheck: 'false', value}) as HTMLInputElement;
    input.addEventListener('focus', () => input.select());
    const button = addHtml(box, 'button', {type: 'button', class: 'fb-btn fb-btn-small'}, 'Copy') as HTMLButtonElement;
    button.onclick = () => copy(value, button, input);
    return row;
}

/** The "In reply to …" line that a reply's HTML starts with, for readers without inReplyTo (RFC-1
 *  "Fallback HTML"). feedboard removes it when it republishes the item. */
export const replyFallbackHtml = (target: string) =>
    `<p class="${REPLY_FALLBACK_CLASS}">In reply to <a href="${escapeHtml(target)}">${escapeHtml(target)}</a></p>`;

/** A reader that supports feedboard: posting and replying there is a matter of following the forum. */
export const READER = {name: 'Downread', url: 'https://downread.com/'};

/** The panel for replying to `target` (or, with kind 'post', posting to the board `target`). It tells
 *  people to use a reader that supports feedboard, with the forum's @host; the RFC-4 details (the
 *  address to reply to and the webmention endpoint) are behind "Technical details". */
export function replyPanel(target: string, submissions: Submissions | undefined, kind: 'reply' | 'post', host: string): HTMLElement {
    const panel = newHtml('div', {class: 'fb-reply-panel'});
    const handle = '@' + host;
    const reader = newHtml('a', {href: READER.url, target: '_blank', rel: 'noopener'}, READER.name);
    addHtml(panel, 'p', {class: 'fb-reply-intro'}, kind == 'reply'
        ? ['To reply, use a feed reader that supports feedboard, like ', reader, '. Add ', newHtml('strong', {}, handle), ' there, and you can reply to everything in this forum.']
        : ['To post, use a feed reader that supports feedboard, like ', reader, '. Add ', newHtml('strong', {}, handle), ' there, and you can post to this board and reply to everything in this forum.']);
    panel.appendChild(copyRow('Forum', handle));

    const endpoint = submissions?.url;
    if (endpoint) {
        const details = addHtml(panel, 'details', {class: 'fb-reply-details'});
        addHtml(details, 'summary', {}, 'Technical details');
        addHtml(details, 'p', {class: 'fb-reply-tech'}, kind == 'reply'
            ? ['Any feed works (RSS or JSON Feed): publish an item with ', newHtml('code', {}, 'inReplyTo'),
                ' set to this address, then send a webmention with your feed’s URL + ', newHtml('code', {}, '#guid'), ' as source and this address as target.']
            : ['Any feed works (RSS or JSON Feed): publish an item with ', newHtml('code', {}, 'inReplyTo'),
                ' set to the board’s address, then send a webmention with your feed’s URL + ', newHtml('code', {}, '#guid'), ' as source and the board’s address as target.']);
        details.appendChild(copyRow(kind == 'reply' ? 'In reply to' : 'Board address', target));
        details.appendChild(copyRow('First line of the item’s HTML, for readers without inReplyTo', replyFallbackHtml(target)));
        details.appendChild(copyRow('Webmention endpoint', endpoint));
        addHtml(details, 'p', {class: 'fb-reply-help'}, newHtml('a', {href: RFC4_URL, target: '_blank', rel: 'noopener'}, 'How posting with a feed works'));
    }
    if (submissions?.tos && /^https?:\/\//i.test(submissions.tos))
        addHtml(panel, 'p', {class: 'fb-reply-help'}, ['Please read the ', newHtml('a', {href: submissions.tos, target: '_blank', rel: 'noopener'}, 'rules'), ' first.']);
    return panel;
}

/** A button that shows and hides a reply panel, put after `anchor`'s parent row. */
export function replyToggle(label: string, makePanel: () => HTMLElement, placeAfter: () => Element, cls = 'fb-action'): HTMLButtonElement {
    const button = newHtml('button', {type: 'button', class: cls, 'aria-expanded': 'false'}, label) as HTMLButtonElement;
    let panel: HTMLElement | undefined;
    button.onclick = () => {
        const open = button.getAttribute('aria-expanded') != 'true';
        button.setAttribute('aria-expanded', String(open));
        if (open) {
            panel ??= makePanel();
            placeAfter().after(panel);
            panel.querySelector('input')?.focus({preventScroll: true});
        } else
            panel?.remove();
    };
    return button;
}
