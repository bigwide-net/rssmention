// Validates and normalizes submitted content. Markdown (preferred) is converted to HTML; the HTML is
// then checked with a strict tokenizer: tags must be properly nested and closed, only elements
// allowed by the rules may appear, and all attributes except a@href, img@src and img@alt are removed.
// With allowCards, sharing cards may appear at the top level, with their own elements and attributes.
import MarkdownIt from 'markdown-it';
import { LinkifyIt } from 'linkify-it';
import { SubmissionRules, TitleRule } from './config';
import { isForbiddenCodePoint } from './sanitize';

export type FailureCode =
    | 'empty-content' | 'too-short' | 'too-long' | 'malformed-html' | 'forbidden-element' | 'bad-nesting' | 'missing-attribute'
    | 'invalid-url' | 'url-too-long' | 'link-text-too-long' | 'weird-formatting' | 'title-required' | 'title-not-allowed'
    | 'title-too-long' | 'invalid-card';

export interface ContentFailure {
    ok: false;
    code: FailureCode;
    text: string;
}

export interface ContentSuccess {
    ok: true;
    html: string;
    markdown?: string;
}

export type ContentResult = ContentSuccess | ContentFailure;

export interface ContentInput {
    markdown?: string;
    html?: string;
    text?: string;
}

export const MAX_URL_LENGTH = 512;
export const MAX_LINK_TEXT_LENGTH = 120;
// Sharing and Linking: link texts in cards may be longer, for long titles.
export const MAX_CARD_LINK_TEXT_LENGTH = 300;
export const MAX_TITLE_LENGTH = 200;
const MAX_CONSECUTIVE_BR = 2;
// How much longer than maxLength submitted HTML may be because of fallback HTML, which doesn't count.
const MAX_FALLBACK_LENGTH = 4000;
// How much longer than maxLength submitted HTML may be because of the markup of cards, which doesn't count (Sharing and
// Linking).
const MAX_CARD_MARKUP_LENGTH = 8000;

const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false });
const linkify = new LinkifyIt().set({ fuzzyLink: false, fuzzyEmail: false, fuzzyIP: false });

// Element -> the rule that allows it. Elements without entry are always forbidden.
const ELEMENT_RULES: Record<string, keyof SubmissionRules | 'always'> = {
    p: 'always', br: 'always',
    strong: 'allowStyle', em: 'allowStyle', s: 'allowStyle',
    a: 'allowLinks',
    code: 'allowCode', pre: 'allowCode',
    q: 'allowQuote', blockquote: 'allowQuote',
    img: 'allowImages',
    table: 'allowTables', thead: 'allowTables', tbody: 'allowTables', tr: 'allowTables', td: 'allowTables', th: 'allowTables',
    ul: 'allowLists', ol: 'allowLists', li: 'allowLists',
    h1: 'allowHeadlines', h2: 'allowHeadlines', h3: 'allowHeadlines', h4: 'allowHeadlines', h5: 'allowHeadlines', h6: 'allowHeadlines',
};
const VOID_ELEMENTS = new Set(['br', 'img']);
const KEPT_ATTRIBUTES: Record<string, string[]> = { a: ['href'], img: ['src', 'alt'] };
const REQUIRED_ATTRIBUTES: Record<string, string> = { a: 'href', img: 'src' };
// Allowed parents for elements that must be nested in a specific way.
const REQUIRED_PARENTS: Record<string, string[]> = {
    thead: ['table'], tbody: ['table'], tr: ['table', 'thead', 'tbody'], td: ['tr'], th: ['tr'], li: ['ul', 'ol'],
};
// Elements that may only contain the given elements (and whitespace).
const ALLOWED_CHILDREN: Record<string, string[]> = {
    table: ['thead', 'tbody', 'tr'], thead: ['tr'], tbody: ['tr'], tr: ['td', 'th'], ul: ['li'], ol: ['li'],
};

// sharing cards (allowCards): the elements inside a card, with the classes and attributes each may have.
// Other classes reject the submission, other attributes are removed.
const CARD_ELEMENTS: Record<string, { classes: string[], attrs: string[] }> = {
    p: { classes: ['p-summary'], attrs: [] },
    div: { classes: ['e-content'], attrs: [] },
    a: { classes: ['u-url', 'p-name', 'p-publication', 'p-author', 'h-card'], attrs: ['href', 'data-feed-href', 'data-socialspec'] },
    span: { classes: ['p-publication', 'p-author'], attrs: ['data-socialspec'] },
    time: { classes: ['dt-published'], attrs: ['datetime'] },
    img: { classes: ['u-photo'], attrs: ['src', 'alt', 'width', 'height'] },
    strong: { classes: [], attrs: [] },
};
const CARD_CLASSES = ['sharing-card', 'h-cite'];
const CARD_KINDS = ['u-repost-of', 'u-quotation-of'];
// A socialspec account: @ and a host name.
const SOCIALSPEC_RE = /^@?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

const classesOf = (t: { attrs: Record<string, string> }) => [...new Set((t.attrs.class ?? '').split(/\s+/).filter(Boolean))];
const isCardStart = (t: Token) => t.type == 'open' && t.name == 'blockquote' && classesOf(t).includes('sharing-card');

// `size`: the characters of the submitted HTML that the token was parsed from (tokenize() only).
type Token = (
    | { type: 'open', name: string, attrs: Record<string, string> }
    | { type: 'close', name: string }
    | { type: 'text', raw: string }
) & { size?: number };

const fail = (code: FailureCode, text: string): ContentFailure => ({ ok: false, code, text });

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function numericRefCodePoint(e: string): number {
    return e[1] == 'x' || e[1] == 'X' ? parseInt(e.substring(2), 16) : parseInt(e.substring(1), 10);
}

// Decodes character references. References to characters that sanitizing removes (controls, bidi
// overrides, ...) decode to nothing, so they can't be smuggled in as &#x202E; or &#1;.
export function decodeEntities(s: string): string {
    return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (m, e: string) => {
        if (e[0] == '#') {
            const code = numericRefCodePoint(e);
            try {
                const c = String.fromCodePoint(code);
                return isForbiddenCodePoint(code) ? '' : c;
            } catch { return m; }
        }
        return NAMED_ENTITIES[e] ?? m;
    });
}

// Removes numeric character references to forbidden characters from raw HTML text, which is kept encoded.
function dropForbiddenRefs(raw: string): string {
    return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+);/g, (m, e: string) => {
        const code = numericRefCodePoint(e);
        return code <= 0x10FFFF && isForbiddenCodePoint(code) ? '' : m;
    });
}

export function escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const OPEN_TAG_RE = /^<([a-zA-Z][a-zA-Z0-9]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/;
const CLOSE_TAG_RE = /^<\/([a-zA-Z][a-zA-Z0-9]*)\s*>/;
const ATTR_RE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

// Strict tokenizer. Returns a failure for anything that isn't a plain tag, comment or text.
function tokenize(html: string): Token[] | ContentFailure {
    const tokens: Token[] = [];
    let pos = 0;
    while (pos < html.length) {
        const lt = html.indexOf('<', pos);
        if (lt < 0) {
            tokens.push({ type: 'text', raw: dropForbiddenRefs(html.substring(pos)), size: html.length - pos });
            break;
        }
        if (lt > pos)
            tokens.push({ type: 'text', raw: dropForbiddenRefs(html.substring(pos, lt)), size: lt - pos });
        const rest = html.substring(lt);
        if (rest.startsWith('<!--')) {
            const end = html.indexOf('-->', lt + 4);
            if (end < 0) return fail('malformed-html', 'Unterminated HTML comment');
            pos = end + 3;
            continue;
        }
        let m = CLOSE_TAG_RE.exec(rest);
        if (m) {
            tokens.push({ type: 'close', name: m[1].toLowerCase(), size: m[0].length });
            pos = lt + m[0].length;
            continue;
        }
        m = OPEN_TAG_RE.exec(rest);
        if (!m)
            return fail('malformed-html', `Malformed HTML near "${rest.substring(0, 30)}"`);
        const name = m[1].toLowerCase();
        const attrs: Record<string, string> = {};
        for (const a of m[2].matchAll(ATTR_RE))
            attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
        tokens.push({ type: 'open', name, attrs, size: m[0].length });
        if (m[3]) {
            if (!VOID_ELEMENTS.has(name))
                return fail('malformed-html', `<${name}/> must not be self-closing`);
        }
        if (VOID_ELEMENTS.has(name))
            tokens.push({ type: 'close', name });
        pos = lt + m[0].length;
    }
    return tokens;
}

function checkUrl(name: string, attr: string, value: string): ContentFailure | undefined {
    if (value.length > MAX_URL_LENGTH)
        return fail('url-too-long', `${name}@${attr} exceeds ${MAX_URL_LENGTH} characters`);
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return fail('invalid-url', `${name}@${attr} must be an absolute URL: ${value.substring(0, 80)}`);
    }
    if (url.protocol != 'http:' && url.protocol != 'https:')
        return fail('invalid-url', `${name}@${attr} must be a http(s) URL`);
    return undefined;
}

// The card element of Sharing and Linking, sanitized: its classes in order, and `cite`.
function openCard(token: Token & { type: 'open' }): { token: Token, quote: boolean } | ContentFailure {
    const classes = classesOf(token);
    if (!CARD_CLASSES.every(c => classes.includes(c)))
        return fail('invalid-card', 'A sharing card needs the classes sharing-card and h-cite');
    const unknown = classes.find(c => !CARD_CLASSES.includes(c) && !CARD_KINDS.includes(c));
    if (unknown)
        return fail('invalid-card', `The class ${unknown} is not allowed on a sharing card`);
    const kinds = CARD_KINDS.filter(k => classes.includes(k));
    if (kinds.length > 1)
        return fail('invalid-card', 'A sharing card is a share (u-repost-of) or a quote (u-quotation-of), not both');
    const attrs: Record<string, string> = { class: [...CARD_CLASSES, ...kinds].join(' ') };
    if (token.attrs.cite !== undefined) {
        const urlFailure = checkUrl('blockquote', 'cite', token.attrs.cite);
        if (urlFailure) return urlFailure;
        attrs.cite = token.attrs.cite;
    }
    return { token: { type: 'open', name: 'blockquote', attrs }, quote: kinds[0] == 'u-quotation-of' };
}

// An element inside a card (not in its quoted text), sanitized.
type OpenToken = Token & { type: 'open' };

function cardElement(token: OpenToken): OpenToken | ContentFailure {
    const spec = CARD_ELEMENTS[token.name];
    if (!spec)
        return fail('forbidden-element', `The element <${token.name}> is not allowed in a sharing card`);
    const classes = classesOf(token);
    const unknown = classes.find(c => !spec.classes.includes(c));
    if (unknown)
        return fail('invalid-card', `The class ${unknown} is not allowed on <${token.name}> in a sharing card`);
    const attrs: Record<string, string> = classes.length ? { class: classes.join(' ') } : {};
    for (const attr of spec.attrs) {
        const value = token.attrs[attr];
        if (value === undefined) continue;
        if (attr == 'href' || attr == 'src' || attr == 'data-feed-href') {
            const urlFailure = checkUrl(token.name, attr, value);
            if (urlFailure) return urlFailure;
            if (attr == 'data-feed-href' && !value.startsWith('https://'))
                return fail('invalid-card', `${token.name}@data-feed-href must be an https URL`);
        } else if (attr == 'data-socialspec') {
            if (!classes.includes('p-author')) continue;
            if (value.length > 254 || !SOCIALSPEC_RE.test(value))
                return fail('invalid-card', `data-socialspec must be a socialspec account such as @example.com: ${value.substring(0, 80)}`);
        } else if (attr == 'datetime') {
            if (value.length > 64 || isNaN(Date.parse(value)))
                return fail('invalid-card', `time@datetime must be an RFC 3339 date: ${value.substring(0, 80)}`);
        } else if ((attr == 'width' || attr == 'height') && !/^[1-9][0-9]{0,4}$/.test(value))
            continue;
        attrs[attr] = value;
    }
    const requiredAttr = REQUIRED_ATTRIBUTES[token.name];
    if (requiredAttr && !attrs[requiredAttr])
        return fail('missing-attribute', `<${token.name}> requires the ${requiredAttr} attribute`);
    return { type: 'open', name: token.name, attrs };
}

// Validates the token stream against the rules and returns the sanitized tokens.
function validateTokens(tokens: Token[], rules: SubmissionRules): Token[] | ContentFailure {
    const out: Token[] = [];
    const stack: string[] = [];
    let linkText: string | undefined, linkMax = MAX_LINK_TEXT_LENGTH;
    // The card being validated (Sharing and Linking), and the stack depth of its quoted text (div.e-content), if inside
    // it.
    let card: { quote: boolean, url: boolean, content: boolean } | undefined;
    let quotedDepth: number | undefined;
    for (const token of tokens) {
        const parent = stack[stack.length - 1];
        if (token.type == 'text') {
            if (parent && ALLOWED_CHILDREN[parent] && token.raw.trim())
                return fail('bad-nesting', `Text is not allowed directly inside <${parent}>`);
            if (linkText !== undefined) linkText += decodeEntities(token.raw);
            out.push(token);
            continue;
        }
        if (token.type == 'close') {
            if (parent != token.name)
                return fail('malformed-html', parent ? `Expected </${parent}> but found </${token.name}>` : `Unexpected </${token.name}>`);
            stack.pop();
            if (token.name == 'a') {
                if (linkText!.trim().length > linkMax)
                    return fail('link-text-too-long', `Link text exceeds ${linkMax} characters`);
                linkText = undefined;
            }
            if (stack.length == quotedDepth) quotedDepth = undefined;
            if (card && !stack.length) {
                if (!card.url)
                    return fail('invalid-card', 'A sharing card needs a link with the class u-url');
                if (card.quote && !card.content)
                    return fail('invalid-card', 'A quote card needs the quoted text, in a div with the class e-content');
                card = undefined;
            }
            out.push(token);
            continue;
        }
        if (!card && isCardStart(token)) {
            if (!rules.allowCards)
                return fail('forbidden-element', 'Sharing cards are not allowed (allowCards is disabled)');
            if (stack.length)
                return fail('bad-nesting', 'Sharing cards must be at the top level of the content');
            const opened = openCard(token);
            if ('ok' in opened) return opened;
            card = { quote: opened.quote, url: false, content: false };
            stack.push('blockquote');
            out.push(opened.token);
            continue;
        }
        if (card && quotedDepth === undefined) {
            const sanitized = cardElement(token);
            if ('ok' in sanitized) return sanitized;
            const isContent = sanitized.attrs.class?.split(' ').includes('e-content');
            if ((token.name == 'p' || token.name == 'div') && stack.length != 1)
                return fail('bad-nesting', `<${token.name}> must be directly inside the sharing card`);
            if (token.name == 'div') {
                if (!isContent) return fail('invalid-card', 'A <div> in a sharing card must have the class e-content');
                if (!card.quote) return fail('invalid-card', 'Only quote cards (u-quotation-of) have quoted text');
                if (card.content) return fail('invalid-card', 'A quote card has one quoted text');
                card.content = true;
                quotedDepth = stack.length;
            }
            if (token.name == 'a') {
                if (stack.includes('a')) return fail('bad-nesting', 'Links must not be nested');
                if (sanitized.attrs.class?.split(' ').includes('u-url')) card.url = true;
                linkText = '';
                linkMax = MAX_CARD_LINK_TEXT_LENGTH;
            }
            stack.push(token.name);
            out.push(sanitized);
            continue;
        }
        const rule = ELEMENT_RULES[token.name];
        if (!rule)
            return fail('forbidden-element', `The element <${token.name}> is not allowed`);
        if (rule != 'always' && !rules[rule])
            return fail('forbidden-element', `The element <${token.name}> is not allowed (${rule} is disabled)`);
        const required = REQUIRED_PARENTS[token.name];
        if (required && !required.includes(parent))
            return fail('bad-nesting', `<${token.name}> must be inside ${required.map(p => `<${p}>`).join(' or ')}`);
        if (parent && ALLOWED_CHILDREN[parent] && !ALLOWED_CHILDREN[parent].includes(token.name))
            return fail('bad-nesting', `<${token.name}> is not allowed directly inside <${parent}>`);
        if (token.name == 'a' && stack.includes('a'))
            return fail('bad-nesting', 'Links must not be nested');
        const attrs: Record<string, string> = {};
        for (const attr of KEPT_ATTRIBUTES[token.name] ?? [])
            if (token.attrs[attr] !== undefined) attrs[attr] = token.attrs[attr];
        const requiredAttr = REQUIRED_ATTRIBUTES[token.name];
        if (requiredAttr) {
            if (!attrs[requiredAttr])
                return fail('missing-attribute', `<${token.name}> requires the ${requiredAttr} attribute`);
            const urlFailure = checkUrl(token.name, requiredAttr, attrs[requiredAttr]);
            if (urlFailure) return urlFailure;
        }
        if (token.name == 'a') {
            linkText = '';
            linkMax = MAX_LINK_TEXT_LENGTH;
        }
        stack.push(token.name);
        out.push({ type: 'open', name: token.name, attrs });
    }
    if (stack.length)
        return fail('malformed-html', `Unclosed <${stack[stack.length - 1]}>`);
    return out;
}

/** For each token, whether it belongs to a sharing card at the top level (Sharing and Linking), the card element included. */
function cardFlags(tokens: Token[]): boolean[] {
    let depth = 0, inCard = false;
    return tokens.map(t => {
        if (!depth && isCardStart(t)) inCard = true;
        const flag = inCard;
        if (t.type == 'open') depth++;
        else if (t.type == 'close' && !--depth) inCard = false;
        return flag;
    });
}

export interface SharingCard {
    kind: 'share' | 'quote' | 'link';
    /** The web page of the shared post (`href` of the `u-url` link). */
    url: string;
    /** Its item address (`data-feed-href` of the `u-url` link), if any. */
    feedHref?: string;
    /** The author's socialspec account (`data-socialspec` of `p-author`), if any. */
    socialSpec?: string;
}

/** The sharing cards at the top level of republished Comment HTML (Sharing and Linking), in order. */
export function sharingCards(html: string): SharingCard[] {
    const tokens = tokenize(html);
    if (!Array.isArray(tokens)) return [];
    const flags = cardFlags(tokens);
    const cards: SharingCard[] = [];
    let current: Partial<SharingCard> | undefined, depth = 0, quotedDepth: number | undefined;
    tokens.forEach((t, i) => {
        if (!flags[i]) return;
        if (t.type == 'close') {
            depth--;
            if (depth == quotedDepth) quotedDepth = undefined;
            if (!depth && current?.url) cards.push(current as SharingCard);
            return;
        }
        if (t.type != 'open') return;
        const classes = classesOf(t);
        if (!depth)
            current = { kind: classes.includes('u-repost-of') ? 'share' : classes.includes('u-quotation-of') ? 'quote' : 'link' };
        else if (quotedDepth === undefined) {
            if (classes.includes('e-content')) quotedDepth = depth;
            if (t.name == 'a' && classes.includes('u-url') && !current!.url) {
                current!.url = t.attrs.href;
                if (t.attrs['data-feed-href']) current!.feedHref = t.attrs['data-feed-href'];
            }
            if (classes.includes('p-author') && t.attrs['data-socialspec'] && !current!.socialSpec)
                current!.socialSpec = t.attrs['data-socialspec'];
        }
        depth++;
    });
    return cards;
}

// Fallback HTML that submissions may carry and that is removed before republishing.
const DROPPED_FALLBACK_CLASSES = ['without-extension-actions'];

/**
 * Removes the fallback HTML of feed actions (class `without-extension-actions`) with its content.
 * Posts and comments carry no actions: whatever a submission says about actions would be misleading on
 * this site, so it is dropped silently.
 */
function dropFallbacks(tokens: Token[]): Token[] {
    const out: Token[] = [];
    let depth = 0;
    for (const t of tokens) {
        if (depth) {
            if (t.type == 'open') depth++;
            else if (t.type == 'close') depth--;
            continue;
        }
        if (t.type == 'open' && (t.attrs.class ?? '').split(/\s+/).some(c => DROPPED_FALLBACK_CLASSES.includes(c))) depth = 1;
        else out.push(t);
    }
    return out;
}

// Removes <br> runs longer than MAX_CONSECUTIVE_BR (whitespace in between doesn't break a run).
function collapseBreaks(tokens: Token[]): Token[] {
    const out: Token[] = [];
    let run = 0;
    for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.type == 'open' && t.name == 'br') {
            run++;
            i++; // skip the matching close token
            if (run > MAX_CONSECUTIVE_BR) continue;
            out.push(t, tokens[i]);
        } else {
            if (!(t.type == 'text' && !t.raw.trim())) run = 0;
            out.push(t);
        }
    }
    return out;
}

const INLINE_ELEMENTS = new Set(['strong', 'em', 's', 'a', 'code', 'q', 'span', 'time']);

// Length of the visible text, with whitespace runs collapsed to one space. Block elements and <br>
// separate words; inline elements don't.
function plainText(tokens: Token[]): string {
    const text = tokens.map(t => t.type == 'text' ? decodeEntities(t.raw) : INLINE_ELEMENTS.has(t.name) ? '' : ' ').join('');
    return text.replace(/\s+/g, ' ').trim();
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The grapheme clusters (user-perceived characters) of a string: an emoji such as ❤️ or 👨‍👩‍👧 is one. */
export const graphemes = (s: string) => Array.from(segmenter.segment(s), g => g.segment);

// Characters of visible text, in grapheme clusters, as reaction counts them.
const textLength = (tokens: Token[]) => graphemes(plainText(tokens)).length;

/**
 * The visible text of submitted content (Comment HTML, what minLength counts): without markup and fallback HTML,
 * whitespace collapsed. Undefined if the HTML is malformed.
 */
export function visibleText(input: ContentInput): string | undefined {
    const md = input.markdown?.trim();
    const source = md ?? input.html?.trim() ?? input.text?.trim();
    if (!source) return '';
    const tokens = tokenize(md !== undefined ? markdownToHtml(md) : input.html?.trim() ? source : textToHtml(source));
    return Array.isArray(tokens) ? plainText(dropFallbacks(tokens)) : undefined;
}

function checkFormatting(tokens: Token[]): ContentFailure | undefined {
    const len = textLength(tokens);
    const brs = tokens.filter(t => t.type == 'open' && t.name == 'br').length;
    const ps = tokens.filter(t => t.type == 'open' && t.name == 'p').length;
    const maxBr = 3 + Math.floor(len / 80), maxP = 3 + Math.floor(len / 200);
    if (brs > maxBr)
        return fail('weird-formatting', `Too many line breaks for the text length (${brs}, max. ${maxBr})`);
    if (ps > maxP)
        return fail('weird-formatting', `Too many paragraphs for the text length (${ps}, max. ${maxP})`);
    return undefined;
}

// Turns bare http(s) URLs in text into links, except inside links, code and sharing cards.
function autoLink(tokens: Token[]): Token[] {
    const out: Token[] = [];
    const inCard = cardFlags(tokens);
    let protectedDepth = 0;
    for (const [i, t] of tokens.entries()) {
        if (t.type == 'open' && ['a', 'code', 'pre'].includes(t.name)) protectedDepth++;
        if (t.type == 'close' && ['a', 'code', 'pre'].includes(t.name)) protectedDepth--;
        const matches = t.type == 'text' && !protectedDepth && !inCard[i] ? linkify.match(t.raw) : null;
        if (t.type != 'text' || !matches) {
            out.push(t);
            continue;
        }
        let pos = 0;
        for (const m of matches) {
            const href = decodeEntities(m.raw);
            if (!/^https?:\/\//i.test(href) || href.length > MAX_URL_LENGTH) continue;
            if (m.index > pos) out.push({ type: 'text', raw: t.raw.substring(pos, m.index) });
            out.push({ type: 'open', name: 'a', attrs: { href } }, { type: 'text', raw: t.raw.substring(m.index, m.lastIndex) }, { type: 'close', name: 'a' });
            pos = m.lastIndex;
        }
        if (pos < t.raw.length) out.push({ type: 'text', raw: t.raw.substring(pos) });
    }
    return out;
}

function serialize(tokens: Token[]): string {
    return tokens.map(t => {
        if (t.type == 'text') return t.raw;
        if (t.type == 'close') return VOID_ELEMENTS.has(t.name) ? '' : `</${t.name}>`;
        const attrs = Object.entries(t.attrs).map(([k, v]) => ` ${k}="${escapeHtml(v)}"`).join('');
        return `<${t.name}${attrs}>`;
    }).join('');
}

export function textToHtml(text: string): string {
    return text.trim().split(/\n\s*\n/).map(p => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`).join('\n');
}

export function markdownToHtml(md: string): string {
    return markdown.render(md).trim();
}

/**
 * Validates submitted content. `kind` ("Post" or "Comment") is used in messages.
 */
export function processContent(input: ContentInput, rules: SubmissionRules, kind = 'Post'): ContentResult {
    const md = input.markdown?.trim();
    const source = md ?? input.html?.trim() ?? input.text?.trim();
    if (!source)
        return fail('empty-content', `${kind} has no content`);
    const fromHtml = md === undefined && !!input.html?.trim();
    const tooLong = (length: number) =>
        fail('too-long', `${kind} limit of ${rules.maxLength} characters exceeded: ${length} characters in ${kind.toLowerCase()}`);
    // maxLength counts the submitted form (Comment HTML) without fallback HTML (Feed Submissions), and cards with their
    // visible text only (Sharing and Linking), so only HTML with a fallback or cards may be longer here, by a bounded
    // amount.
    const hasFallback = fromHtml && DROPPED_FALLBACK_CLASSES.some(c => source.includes(c));
    const hasCards = fromHtml && rules.allowCards && source.includes('sharing-card');
    const mayShrink = (hasFallback || hasCards)
        && source.length <= rules.maxLength + (hasFallback ? MAX_FALLBACK_LENGTH : 0) + (hasCards ? MAX_CARD_MARKUP_LENGTH : 0);
    if (source.length > rules.maxLength && !mayShrink)
        return tooLong(source.length);
    const html = md !== undefined ? markdownToHtml(md) : fromHtml ? source : textToHtml(source);

    const tokens = tokenize(html);
    if (!Array.isArray(tokens)) return tokens;
    const kept = dropFallbacks(tokens);
    if (mayShrink) {
        const size = (ts: Token[]) => ts.reduce((n, t) => n + (t.size ?? 0), 0);
        const inCard = cardFlags(kept);
        const cardMarkup = hasCards ? kept.filter((t, i) => inCard[i] && t.type != 'text') : [];
        const length = source.length - size(tokens) + size(kept) - size(cardMarkup);
        if (length > rules.maxLength) return tooLong(length);
    }
    const validated = validateTokens(kept, rules);
    if (!Array.isArray(validated)) return validated;
    let result = collapseBreaks(validated);
    // Cards bring their own paragraphs: only the author's text counts for its formatting.
    const inCard = cardFlags(result);
    const formatFailure = checkFormatting(result.filter((_, i) => !inCard[i]));
    if (formatFailure) return formatFailure;
    if (rules.urlAutoLinking)
        result = autoLink(result);
    if (!textLength(result) && !result.some(t => t.type == 'open' && t.name == 'img'))
        return fail('empty-content', `${kind} has no content`);
    const len = textLength(result);
    if (len < rules.minLength)
        return fail('too-short', `${kind} must have at least ${rules.minLength} characters of text: ${len} characters in ${kind.toLowerCase()}`);
    return { ok: true, html: serialize(result).trim(), markdown: md };
}

export function processTitle(title: string | undefined, rule: TitleRule, kind = 'Post'): { ok: true, title?: string } | ContentFailure {
    const t = title?.replace(/\s+/g, ' ').trim() || undefined;
    if (rule == 'required' && !t)
        return fail('title-required', `${kind}s require a title`);
    if (rule == 'none' && t)
        return fail('title-not-allowed', `${kind}s must not have a title`);
    if (t && t.length > MAX_TITLE_LENGTH)
        return fail('title-too-long', `Title exceeds ${MAX_TITLE_LENGTH} characters`);
    return { ok: true, title: t };
}
