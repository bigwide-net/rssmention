import { allowedReactions, itemReactions, reactionsBar } from '../src/reactions';

// jsdom has no dialog methods.
beforeAll(() => {
    const proto = HTMLDialogElement.prototype as any;
    proto.show ??= function (this: HTMLDialogElement) { this.setAttribute('open', ''); };
    proto.close ??= function (this: HTMLDialogElement) { this.removeAttribute('open'); };
});

const policy = (reactions: unknown) => ({policies: {reactions}});
const texts = (root: Element, selector: string) => Array.from(root.querySelectorAll(selector), e => e.textContent);

test('the allowed reactions: grapheme clusters without whitespace and repeats', () => {
    expect(allowedReactions(policy('👍 ❤️😂👨‍👩‍👧👍'))).toEqual(['👍', '❤️', '😂', '👨‍👩‍👧']);
    expect(allowedReactions(policy(['👍']))).toEqual([]);
    expect(allowedReactions(undefined)).toEqual([]);
});

test('counts are untrusted: only single emoji with whole counts of at least 1', () => {
    expect(itemReactions({_reactions: {'👍': 3, '❤️': 1, 'ab': 2, '😂': 0, '😮': 1.5, '🎉': '2', ' ': 1}})).toEqual([['👍', 3], ['❤️', 1]]);
    expect(itemReactions({_reactions: ['👍'] as any})).toEqual([]);
    expect(itemReactions({})).toEqual([]);
});

test('no bar without reactions', () => {
    expect(reactionsBar({}, policy('👍'))).toBeUndefined();
    expect(reactionsBar({_reactions: {}}, policy('👍❤️😂'))).toBeUndefined();
});

test('with one or two possible reactions, each with its count', () => {
    const bar = reactionsBar({_reactions: {'👍': 1234, '❤️': 2}}, policy('👍❤️'))!;
    expect(texts(bar, '.fb-reaction')).toEqual(['👍1,234', '❤️2']);
    expect(bar.querySelector('.fb-reaction')!.getAttribute('aria-label')).toBe('1,234 × 👍');
    expect(bar.querySelector('button')).toBeNull();
    // emoji that the policy no longer lists count as possible
    expect(reactionsBar({_reactions: {'👍': 1, '🎉': 1, '😂': 1}}, policy('👍'))!.querySelector('button')).not.toBeNull();
});

describe('with more possible reactions', () => {
    const item = {_reactions: {'👍': 2, '❤️': 5, '😂': 1, '😮': 3}};
    let bar: HTMLElement;
    beforeEach(() => {
        bar = reactionsBar(item, policy('👍❤️😂😮'))!;
        document.body.replaceChildren(bar);
    });

    test('the total and the top three', () => {
        const button = bar.querySelector('button')!;
        expect(texts(button, 'span')).toEqual(['❤️😮👍', '11']);
        expect(button.getAttribute('aria-label')).toBe('11 reactions, show all');
        expect(bar.querySelector('dialog')!.open).toBe(false);
        // also when only one reaction was given so far
        expect(texts(reactionsBar({_reactions: {'😂': 1}}, policy('👍❤️😂'))!, 'button span')).toEqual(['😂', '1']);
    });

    test('a click opens a popup with every reaction, by count', () => {
        const button = bar.querySelector('button')!;
        button.click();
        const dialog = bar.querySelector('dialog')!;
        expect(dialog.open).toBe(true);
        expect(button.getAttribute('aria-expanded')).toBe('true');
        expect(Array.from(dialog.querySelectorAll('li'), li => li.getAttribute('aria-label'))).toEqual(['5 × ❤️', '3 × 😮', '2 × 👍', '1 × 😂']);
        button.click();
        expect(dialog.open).toBe(false);
    });

    test('the popup closes on a click elsewhere and on Escape', () => {
        const button = bar.querySelector('button')!;
        const dialog = bar.querySelector('dialog')!;
        button.click();
        dialog.querySelector('li')!.click();
        expect(dialog.open).toBe(true);
        document.body.click();
        expect(dialog.open).toBe(false);
        expect(button.getAttribute('aria-expanded')).toBe('false');
        button.click();
        document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
        expect(dialog.open).toBe(false);
        expect(document.activeElement).toBe(button);
    });
});
