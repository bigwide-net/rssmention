// reactions: the allowed emoji of a space, how a submission is told apart from a comment, and the counts
// that the feeds show. A reaction is a submission whose visible text is one allowed emoji; an empty one removes the
// account's reaction. Each account has at most one reaction per post or comment.
import { graphemes, visibleText } from './content';
import type { SourceItem } from './feed-parse';

// Reactions that a space may allow; readers may show only the first 20 (Reactions).
export const MAX_REACTIONS = 20;

/** A reaction without variation selectors and skin tone modifiers: ❤ and ❤️ are the same reaction, and so are 👍 and 👍🏽. */
export const normalizeReaction = (s: string) => s.replace(/[\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}]/gu, '');

/** The reactions of a policy string, one per grapheme cluster, in order, without whitespace and repeats. */
export function parseReactions(policy: string): string[] {
    const result: string[] = [];
    for (const g of graphemes(policy))
        if (g.trim() && normalizeReaction(g) && !result.some(r => normalizeReaction(r) == normalizeReaction(g))) result.push(g);
    return result;
}

/** The allowed reaction that `text` is, spelled as in the policy, if any. */
export const matchReaction = (reactions: string[], text: string) =>
    reactions.find(r => normalizeReaction(r) == normalizeReaction(text));

/**
 * What a submission to a space with reactions is, by its visible text (Comment HTML), counted in grapheme clusters:
 * empty is a removal of the account's reaction, one character a reaction (`text`), more a comment. Titles don't count.
 */
export function classifySubmission(src: SourceItem): { type: 'comment' } | { type: 'removal' } | { type: 'reaction', text: string } {
    const text = visibleText({ markdown: src.markdown, html: src.html, text: src.text });
    // Malformed HTML: a comment, which fails validation.
    if (text === undefined) return { type: 'comment' };
    const chars = graphemes(text);
    if (!chars.length) return { type: 'removal' };
    return chars.length == 1 ? { type: 'reaction', text } : { type: 'comment' };
}

/**
 * The counts of an item as the feeds show them (`_reactions`): under the spelling of the policy, in its order, then the
 * emoji that the policy no longer lists. Undefined without reactions.
 */
export function orderedCounts(reactions: string[] | undefined, counts: Record<string, number> | undefined): Record<string, number> | undefined {
    if (!counts) return undefined;
    const result: Record<string, number> = {};
    const rest = { ...counts };
    for (const r of reactions ?? [])
        for (const [emoji, n] of Object.entries(rest))
            if (normalizeReaction(emoji) == normalizeReaction(r)) {
                result[r] = (result[r] ?? 0) + n;
                delete rest[emoji];
            }
    for (const [emoji, n] of Object.entries(rest))
        result[emoji] = (result[emoji] ?? 0) + n;
    for (const [emoji, n] of Object.entries(result))
        if (n < 1) delete result[emoji];
    return Object.keys(result).length ? result : undefined;
}
