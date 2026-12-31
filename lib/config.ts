import { readFileSync } from 'fs';
import path from 'path';
import JSON5 from 'json5';
import { domainToASCII } from 'url';
import { MAX_DEPTH } from './ids';
import { MAX_REACTIONS, parseReactions } from './reactions';
import { proxyUrl } from './urls';

export type TitleRule = 'allowed' | 'required' | 'none';

// Rules that can be set in submissionRules.general and overridden in .posts / .comments.
export interface SubmissionRules {
    // Min. characters (grapheme clusters) of visible text, after whitespace is collapsed.
    minLength: number;
    maxLength: number;
    urlAutoLinking: boolean;
    allowStyle: boolean;
    allowLinks: boolean;
    allowCode: boolean;
    allowQuote: boolean;
    allowImages: boolean;
    allowTables: boolean;
    allowLists: boolean;
    allowHeadlines: boolean;
    // sharing cards (share, quote and link cards of other posts), with their own elements.
    allowCards: boolean;
    requireSocialSpec: boolean;
    title: TitleRule;
    // Whether authors can change or delete what they submitted: always, never, or for this many minutes after it was published.
    allowEdit: TimedRule;
    allowDelete: TimedRule;
    // posts of groups only: only the group's moderators (and the global ones) may post (Feed Submissions restricted).
    restricted?: boolean;
}

/** Feed Submissions allowEdit and allowDelete: true, false, or a number of minutes after publication (0: never). */
export type TimedRule = boolean | number;

/** Whether the rule allows a change at `now` to an item published at `published` (undefined: not published yet). */
export const allowsChange = (rule: TimedRule, published: string | undefined, now: Date): boolean =>
    typeof rule == 'boolean' ? rule : !!rule && (!published || now.getTime() <= Date.parse(published) + rule * 60_000);

export interface CommentRules extends SubmissionRules {
    // Max comments on one post, on all levels (Feed Submissions commentLimit).
    commentLimit: number;
    // Max nesting level of comments. 1 = only replies to posts.
    maxDepth: number;
}

/**
 * How submissions are moderated before they are published:
 * - `auto`: published at once, without moderation;
 * - `manual`: every submission waits in the moderation queue until a moderator approves or rejects it;
 * - `ai`: a language model rates how likely the submission is acceptable. Above `autoApproveAbove`, it
 *   is published at once; otherwise, or if the model can't be asked, it waits in the queue.
 * With `review`, what is published without a moderator (`auto`, or approved by the model) appears in the
 * queue as well, for moderators to dismiss, or to remove from the site.
 */
export interface ModerationConfig {
    mode: 'auto' | 'manual' | 'ai';
    // auto, ai: moderators review what was published without them
    review: boolean;
    // ai: OpenRouter model id (needs OPENROUTER_API_KEY)
    model: string;
    // ai: the models asked in turn when asking `model` fails (e.g. its provider is overloaded)
    fallbackModels: string[];
    // ai: the probability (0..1) that the submission is acceptable, above which it is published at once
    autoApproveAbove: number;
    // ai: the space's own criteria, added to the general rules
    criteria: string;
    // ai: the model rates encrypted submissions too; otherwise they wait in the queue
    encrypted: boolean;
    // ai: thousands of tokens per day (UTC) that the model may use for the space; then submissions wait
    dailyTokens: number;
}

export const MODERATION_MODES = ['auto', 'manual', 'ai'] as const;
export const DEFAULT_MODERATION_MODEL = 'openai/gpt-5.4-nano';
export const DEFAULT_FALLBACK_MODELS = ['deepseek/deepseek-v4.1-flash-1017'];
export const DEFAULT_AUTO_APPROVE_ABOVE = 0.9;
export const DEFAULT_DAILY_TOKENS = 500;
export const MAX_DAILY_TOKENS = 10000;
export const MAX_CRITERIA_LENGTH = 2000;

// A target that receives submissions: a discussion group (config `groups`) or the comments of a feed
// hosted elsewhere (config `feedComments`, or `proxy` for a feed that rssmention serves with its comments added). Both share storage layout, processing and feeds.
export interface SpaceConfig {
    type: 'group' | 'feed';
    id: string;
    // 'groups/<id>' or 'comments/<id>': the URL path below baseUrl and the data directory below varDir.
    path: string;
    // The public URL that the space's URLs are built from (config `baseUrl` of the entry), without trailing slash,
    // e.g. on a host of its own. Without, the global baseUrl. Groups also accept their URLs below the global one.
    baseUrl?: string;
    name: string;
    topic: string;
    socialSpec?: string;
    // The terms of service: an absolute URL, else (tosFile) a file of the config, served at <space>/tos.<ext>.
    tos?: string;
    tosFile?: ImageFile;
    adminToken: string;
    // false if the group feed accepts no new posts (submissionRules.posts: false, always for feeds).
    acceptPosts: boolean;
    // false if comments are disabled (feeds only: submissionRules.comments: false)
    acceptComments: boolean;
    // true if mentions are accepted (feeds only: submissionRules.mentions: true). Mentions are posts in
    // other feeds that reference a post of the feed; they are republished as links only.
    acceptMentions: boolean;
    posts: SubmissionRules;
    comments: CommentRules;
    // The Reactions RFC: the emoji that readers may react with to posts and comments (submissionRules.reactions), in
    // order.
    // Without, the space takes no reactions.
    reactions?: string[];
    // feeds only: the URLs of the feed whose posts accept comments, e.g. its RSS and JSON versions.
    // Targets are <feed URL>#<guid>.
    feeds?: string[];
    // feeds only: the token with which the feed's publisher notifies the feed's WebSub hub of changes
    // (/comments/<feed>/websub/publish). Without, the feed has no hub, or (a proxy) its source is polled.
    websubToken?: string;
    // proxies only (config `proxy`): rssmention serves the feed itself, with its comments and hub added.
    proxy?: ProxyConfig;
    moderation: ModerationConfig;
    // Hosts of the domains that may moderate the space (identity tokens), besides the global ones.
    moderators: string[];
    // groups only: the icon of the group's feeds, served at /groups/<id>/icon.<ext>. Without, the feeds have
    // the avatar of the group's forum.
    icon?: ImageFile;
}

export type ProxyFormat = 'json' | 'xml';

/**
 * A proxied feed (config `proxy`): rssmention fetches the feed from its `sources` and serves it at
 * /proxy/<id>.(json|xml), in the source's format, with what `add` enables. Its `feeds` are the
 * proxy URLs, then the source URLs.
 */
export interface ProxyConfig {
    // the source URL of each format that is proxied (RSS: xml)
    sources: Partial<Record<ProxyFormat, string>>;
    // without websubToken: how often the source is fetched to notify the hub's subscribers of changes
    pollMinutes?: number;
    add: ProxyAdditions;
    // only some domains may read the feed and its comments, and comment (lib/restricted.ts). Without, everybody may.
    restricted?: RestrictedConfig;
}

/** Who has access to a restricted proxy: the `domains`, and those that the checker at `checkUrl` allows. */
export interface RestrictedConfig {
    // hosts, as identity tokens name them
    domains: string[];
    // a URL template with {profile} (the domain that asks), {feedName} (the entry's name) and {proxyName} (its id)
    checkUrl?: string;
    // how long the checker's answers are cached
    cacheMinutes: number;
}

export const DEFAULT_CHECK_CACHE_MINUTES = 1;
export const MAX_CHECK_CACHE_MINUTES = 24 * 60;

export interface ProxyAdditions {
    // the hub (/comments/<id>/websub) and the proxy URL as the feed's self link, replacing the source's
    websub: boolean;
    // comments, reactions and shares each also add the submissions element (Feed Submissions) with the comment
    // endpoint, and in RSS a webmention link to the mention endpoint if the feed takes mentions and has none
    // each post's replies feed with its comment count (source:comments, _source.comments), and allowComments: false
    // for posts that the admin closed
    comments: boolean;
    // each post's reaction counts, with submissionRules.reactions
    reactions: boolean;
    // each post's share count (its mentions), with submissionRules.mentions
    shares: boolean;
}

export const DEFAULT_POLL_MINUTES = 5;
export const MAX_POLL_MINUTES = 24 * 60;

// A file of the config (an image, or the terms of service), read at startup.
export interface ImageFile {
    // file extension, lower-case, without the dot
    ext: string;
    contentType: string;
    data: Buffer;
}

/**
 * Optional: groups as the boards of a forum, on a host of its own. The forum is described in the host's
 * /.well-known/host-meta.json, which lists the feeds of its groups.
 */
export interface ForumConfig {
    // The host name whose requests it answers, lower-case (ASCII form), or '*' for all others (local testing).
    host: string;
    name: string;
    description?: string;
    // served at /icon.<ext>
    avatar?: ImageFile;
    // a wide image (Site Profiles: 5:1, at least 2500 × 500 pixels), served at /banner.<ext>
    banner?: ImageFile;
    // Markdown, served at /index.md
    homepage?: string;
    // Markdown, served at /.well-known/about.md: the site's profile (AboutSpec, PUPS)
    about?: string;
    // the boards in the order they appear: the forum's groups and feeds on other servers
    boards: ForumBoard[];
    // ids of the forum's groups, in that order
    groups: string[];
    // CSS served at /theme.css with the web interface (config.ui), e.g. a theme of rssmention-ui
    theme?: string;
    // the places the forum wants its visitors to find (Site Profiles links), in their order
    links: ForumLink[];
    // the forum's backup files on other hosts, which lead readers to its new domain if this one is lost (Site Profiles
    // "Moving to another domain")
    backups: string[];
}

/** A link of a forum's profile (Site Profiles "Links"): a web page (`web-link`) or the profile of another domain
 *  (`profile-link`, href `https://<domain>/`), with an optional label. */
export interface ForumLink {
    kind: 'web' | 'profile';
    href: string;
    title?: string;
}

/** A board of a forum: one of its groups, optionally with a shorter title for the forum (default: the group's name),
 *  or a feed on another server, listed in its host-meta.json by URL. */
export type ForumBoard = { group: string, title?: string } | ExternalBoard;

export interface ExternalBoard {
    url: string;
    title: string;
    // the link's media type, from `format` (json, rss, atom), else the URL's extension
    type: string;
    // who may post to it, if it is a group (Feed Submissions `posting`, by feed submissions)
    posting?: 'open' | 'restricted';
}

const FEED_TYPES: Record<string, string> = { json: 'application/feed+json', rss: 'application/rss+xml', atom: 'application/atom+xml' };

/**
 * Optional: the web interface of the forums, a build of rssmention-ui (rssmention-ui/dist), served on every
 * forum's host at / and /p/*. The files are read at startup.
 */
export interface UiConfig {
    indexHtml: Buffer;
    script: Buffer;
    style: Buffer;
}

export const UI_FILES = { indexHtml: 'index.html', script: 'rssmention-ui.js', style: 'rssmention-ui.css' } as const;

/**
 * The WebSub hub (lib/websub.ts) for the groups' posts feeds. At most `maxSubscribers` subscriptions over
 * all feeds; callbacks on `trustedDomains` (well-known cloud feed readers, subdomains included) beyond that.
 */
export interface WebSubConfig {
    enabled: boolean;
    maxSubscribers: number;
    // domains, lower-case, in ASCII form
    trustedDomains: string[];
}

export const DEFAULT_MAX_SUBSCRIBERS = 1000;
export const MAX_SUBSCRIBERS = 100_000;
// Cloud feed readers whose callbacks are accepted beyond maxSubscribers, as domains (subdomains included).
export const TRUSTED_READERS = ['downread.com', 'feedly.com', 'inoreader.com', 'feedbin.com', 'newsblur.com', 'theoldreader.com', 'bazqux.com'];

/** Cloudflare Access in front of the dashboard: the members with an email it signs, in a JWT, sign in with it. */
export interface AccessConfig {
    /** `https://<team>.cloudflareaccess.com`: the `iss` of its JWTs. */
    issuer: string;
    certsUrl: string;
    /** The Application Audience (AUD) tag of the Access application. */
    aud: string;
}

/** The dashboard (handler/dashboard.ts): a web interface for the admin, on a host of its own. */
export interface DashboardConfig {
    /** `https://dashboard.example.com`: where it runs, and the origin of every passkey ceremony. */
    origin: string;
    /** Its host name, lower-case. */
    host: string;
    access?: AccessConfig;
    /** How many fetchers (user agent and address) of each posts feed are remembered, in memory. */
    recentFetchers: number;
}

export const DEFAULT_RECENT_FETCHERS = 1000;
export const MAX_RECENT_FETCHERS = 100_000;

export interface Config {
    port: number;
    // Public URL of this service, without trailing slash. All feed URLs and targets are built from it.
    baseUrl: string;
    varDir: string;
    // Send mentions for republished posts and comments (default true).
    sendMentions: boolean;
    // Hosts of the domains that may moderate every group and feed (identity tokens).
    moderators: string[];
    groups: Record<string, SpaceConfig>;
    // the entries of feedComments and of proxy (with `proxy`), which share the ids below /comments
    feedComments: Record<string, SpaceConfig>;
    // The forums, by the host they are served on (a request's host picks one, see handler/forum.ts).
    forums: ForumConfig[];
    // The forums' web interface (rssmention-ui), if configured.
    ui?: UiConfig;
    websub: WebSubConfig;
    dashboard?: DashboardConfig;
}

export const RSSMENTION_NS = 'https://rssmention.bigwide.net/';

const GENERAL_DEFAULTS: SubmissionRules = {
    minLength: 10,
    maxLength: 4000,
    urlAutoLinking: true,
    allowStyle: true,
    allowLinks: true,
    allowCode: true,
    allowQuote: true,
    allowImages: false,
    allowTables: false,
    allowLists: true,
    allowHeadlines: false,
    allowCards: false,
    requireSocialSpec: false,
    title: 'allowed',
    allowEdit: false,
    allowDelete: false,
};
const COMMENT_DEFAULTS = { commentLimit: 1000, maxDepth: 5 };
// Comments on feeds are usually written for that purpose, by a client that can declare the account.
const FEED_COMMENT_DEFAULTS: Partial<CommentRules> = { ...COMMENT_DEFAULTS, title: 'none', requireSocialSpec: true };

const BOOLEAN_RULES = ['urlAutoLinking', 'allowStyle', 'allowLinks', 'allowCode', 'allowQuote', 'allowImages', 'allowTables',
    'allowLists', 'allowHeadlines', 'allowCards', 'requireSocialSpec', 'restricted'];
const TIMED_RULES = ['allowEdit', 'allowDelete'];
const NUMBER_RULES = ['minLength', 'maxLength', 'commentLimit', 'maxDepth'];

export class ConfigError extends Error {}

function checkRules(where: string, rules: any): Partial<CommentRules> {
    if (rules === undefined) return {};
    if (typeof rules != 'object' || rules === null || Array.isArray(rules))
        throw new ConfigError(`${where} must be an object`);
    for (const [key, value] of Object.entries(rules)) {
        if (BOOLEAN_RULES.includes(key)) {
            if (typeof value != 'boolean') throw new ConfigError(`${where}.${key} must be a boolean`);
        } else if (TIMED_RULES.includes(key)) {
            if (typeof value != 'boolean' && !(Number.isSafeInteger(value) && (value as number) >= 0))
                throw new ConfigError(`${where}.${key} must be a boolean or a number of minutes`);
        } else if (NUMBER_RULES.includes(key)) {
            if (typeof value != 'number' || !Number.isInteger(value) || value < 0) throw new ConfigError(`${where}.${key} must be a non-negative integer`);
            if (key == 'maxDepth' && value > MAX_DEPTH) throw new ConfigError(`${where}.maxDepth may be at most ${MAX_DEPTH}`);
        } else if (key == 'title') {
            if (!['allowed', 'required', 'none'].includes(value as string)) throw new ConfigError(`${where}.title must be allowed, required or none`);
        } else
            throw new ConfigError(`${where}: unknown rule ${key}`);
    }
    return rules;
}

function requireString(where: string, value: any, optional = false): string | undefined {
    if (value === undefined && optional) return undefined;
    if (typeof value != 'string' || !value) throw new ConfigError(`${where} must be a non-empty string`);
    return value;
}

function parseFeedUrls(where: string, value: any): string[] {
    if (!Array.isArray(value) || !value.length) throw new ConfigError(`${where} must be a non-empty array of feed URLs`);
    return value.map((v, i) => {
        let url: URL;
        try {
            url = new URL(v);
        } catch {
            throw new ConfigError(`${where}[${i}] must be an absolute URL`);
        }
        if ((url.protocol != 'http:' && url.protocol != 'https:') || url.hash)
            throw new ConfigError(`${where}[${i}] must be a http(s) URL without fragment`);
        return url.href;
    });
}

function checkId(where: string, id: string, what: string) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id))
        throw new ConfigError(`${where}: ${what} ids must consist of lower-case letters, digits, '-' and '_'`);
}

// submissionRules.reactions: a string of emoji; empty or false for none (e.g. to override a template). The comments of a
// space with reactions need at least 2 characters (Reactions).
function parseReactionRules(where: string, raw: any, comments: CommentRules): { reactions?: string[] } {
    if (raw === undefined || raw === false) return {};
    if (typeof raw != 'string') throw new ConfigError(`${where} must be a string of emoji, e.g. "👍❤️😂"`);
    const reactions = parseReactions(raw);
    if (!reactions.length) return {};
    if (reactions.length > MAX_REACTIONS) throw new ConfigError(`${where} must contain at most ${MAX_REACTIONS} emoji`);
    comments.minLength = Math.max(comments.minLength, 2);
    return { reactions };
}

function checkMinMax(where: string, type: string, r: SubmissionRules) {
    if (r.minLength > r.maxLength)
        throw new ConfigError(`${where}: minLength of ${type} must not exceed maxLength`);
}

/**
 * A moderator id: a domain, as `tim.example.com`, `@tim.example.com` or `https://tim.example.com/`. Returns
 * its host, lower-case and in ASCII form, as identity tokens name it in `sub`.
 */
export function moderatorHost(id: string): string | undefined {
    const host = id.trim().replace(/^@/, '').replace(/^https:\/\//i, '').replace(/\/$/, '');
    if (!/^[^\s/:@?#]+$/.test(host)) return undefined;
    const ascii = domainToASCII(host.toLowerCase());
    return ascii.includes('.') ? ascii : undefined;
}

function parseModerators(where: string, value: any): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw new ConfigError(`${where} must be an array of domains`);
    return value.map((v, i) => {
        const host = typeof v == 'string' ? moderatorHost(v) : undefined;
        if (!host) throw new ConfigError(`${where}[${i}] must be a domain, e.g. "tim.example.com"`);
        return host;
    });
}

function parseModeration(where: string, raw: any): ModerationConfig {
    if (raw === undefined) raw = {};
    if (typeof raw != 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(`${where} must be an object`);
    for (const key of Object.keys(raw))
        if (key == 'autoApproveBelow')
            throw new ConfigError(`${where}.autoApproveBelow is now autoApproveAbove, the probability that a submission is acceptable: 1 - the old value`);
        else if (!['mode', 'review', 'model', 'fallbackModels', 'autoApproveAbove', 'criteria', 'encrypted', 'dailyTokens'].includes(key))
            throw new ConfigError(`${where}: unknown key ${key}`);
    const mode = raw.mode ?? 'auto';
    if (!MODERATION_MODES.includes(mode)) throw new ConfigError(`${where}.mode must be auto, manual or ai`);
    const review = raw.review ?? false;
    if (typeof review != 'boolean') throw new ConfigError(`${where}.review must be a boolean`);
    const encrypted = raw.encrypted ?? false;
    if (typeof encrypted != 'boolean') throw new ConfigError(`${where}.encrypted must be a boolean`);
    const above = raw.autoApproveAbove ?? DEFAULT_AUTO_APPROVE_ABOVE;
    if (typeof above != 'number' || !(above >= 0 && above <= 1)) throw new ConfigError(`${where}.autoApproveAbove must be a probability from 0 to 1`);
    const daily = raw.dailyTokens ?? DEFAULT_DAILY_TOKENS;
    if (!Number.isInteger(daily) || daily < 1 || daily > MAX_DAILY_TOKENS)
        throw new ConfigError(`${where}.dailyTokens must be a whole number of thousands from 1 to ${MAX_DAILY_TOKENS}`);
    const fallbackModels = raw.fallbackModels ?? DEFAULT_FALLBACK_MODELS;
    if (!Array.isArray(fallbackModels) || fallbackModels.some(m => typeof m != 'string' || !m.trim()))
        throw new ConfigError(`${where}.fallbackModels must be an array of model ids`);
    const criteria = raw.criteria ?? '';
    if (typeof criteria != 'string' || criteria.length > MAX_CRITERIA_LENGTH)
        throw new ConfigError(`${where}.criteria must be a string of at most ${MAX_CRITERIA_LENGTH} characters`);
    return {
        mode,
        review,
        model: requireString(`${where}.model`, raw.model, true) ?? DEFAULT_MODERATION_MODEL,
        fallbackModels: fallbackModels.map((m: string) => m.trim()),
        autoApproveAbove: above,
        criteria,
        encrypted,
        dailyTokens: daily,
    };
}

const COMMON_KEYS = ['name', 'topic', 'socialSpec', 'tos', 'adminToken', 'submissionRules', 'moderation', 'moderators'];

// Files that may hold terms of service, by extension.
const TOS_TYPES: Record<string, string> = {
    md: 'text/markdown; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    html: 'text/html; charset=utf-8',
};

// The terms of service: an absolute http(s) URL as it is, else a file relative to the config (tos.md, tos.txt or
// tos.html), served by this service.
function parseTos(where: string, raw: any, baseDir: string): { tos?: string, tosFile?: ImageFile } {
    const tos = requireString(where, raw, true);
    if (!tos || /^https?:\/\//i.test(tos)) return { tos };
    if (/^[a-z][a-z0-9+.-]*:/i.test(tos)) throw new ConfigError(`${where} must be an http(s) URL or a file`);
    const ext = path.extname(tos).slice(1).toLowerCase();
    if (!TOS_TYPES[ext]) throw new ConfigError(`${where} must be an http(s) URL or a file (${Object.keys(TOS_TYPES).map(e => '.' + e).join(', ')})`);
    return { tosFile: { ext, contentType: TOS_TYPES[ext], data: readConfigFile(where, tos, baseDir) } };
}

function commonFields(where: string, raw: any, keys: string[], baseDir: string) {
    if (typeof raw != 'object' || raw === null || Array.isArray(raw)) throw new ConfigError(`${where} must be an object`);
    for (const key of Object.keys(raw))
        if (!keys.includes(key)) throw new ConfigError(`${where}: unknown key ${key}`);
    const adminToken = requireString(`${where}.adminToken`, raw.adminToken)!;
    if (adminToken.length < 12) throw new ConfigError(`${where}.adminToken must have at least 12 characters`);
    const rules = raw.submissionRules ?? {};
    if (typeof rules != 'object' || rules === null) throw new ConfigError(`${where}.submissionRules must be an object`);
    return {
        adminToken,
        rules,
        name: requireString(`${where}.name`, raw.name)!,
        socialSpec: requireString(`${where}.socialSpec`, raw.socialSpec, true)?.replace(/^@/, ''),
        ...parseTos(`${where}.tos`, raw.tos, baseDir),
        moderation: parseModeration(`${where}.moderation`, raw.moderation),
        moderators: parseModerators(`${where}.moderators`, raw.moderators),
    };
}

// The `baseUrl` of a group, feedComments or proxy entry, without trailing slash.
function parseOwnBaseUrl(where: string, raw: any): { baseUrl?: string } {
    if (raw === undefined) return {};
    const url = parseHttpUrl(where, raw);
    if (/[?#]/.test(url)) throw new ConfigError(`${where} must not have a query or fragment`);
    return { baseUrl: url.replace(/\/+$/, '') };
}

function parseGroup(id: string, raw: any, baseDir: string): SpaceConfig {
    const where = `groups.${id}`;
    checkId(where, id, 'group');
    const { rules, ...common } = commonFields(where, raw, [...COMMON_KEYS, 'icon', 'baseUrl'], baseDir);
    const icon = parseImage(`${where}.icon`, raw.icon, baseDir);
    for (const key of Object.keys(rules))
        if (!['general', 'posts', 'comments', 'reactions'].includes(key))
            throw new ConfigError(`${where}.submissionRules: unknown key ${key}`);
    const general = checkRules(`${where}.submissionRules.general`, rules.general);
    const postsDisabled = rules.posts === false;
    const posts = checkRules(`${where}.submissionRules.posts`, postsDisabled ? undefined : rules.posts);
    const comments = checkRules(`${where}.submissionRules.comments`, rules.comments);
    for (const key of ['maxDepth', 'commentLimit'])
        if (key in general || key in posts)
            throw new ConfigError(`${where}: ${key} is only allowed in submissionRules.comments` +
                (key == 'commentLimit' ? '; it limits the comments per post, on all levels' : ''));
    if ('restricted' in general || 'restricted' in comments)
        throw new ConfigError(`${where}: restricted is only allowed in submissionRules.posts`);
    const postRules: SubmissionRules = { ...GENERAL_DEFAULTS, ...general, ...posts };
    // Only a domain can be a moderator: restricted posts need the socialspec account (Feed Submissions).
    if (postRules.restricted) postRules.requireSocialSpec = true;
    else delete postRules.restricted;
    const commentRules = { ...GENERAL_DEFAULTS, ...COMMENT_DEFAULTS, ...general, ...comments } as CommentRules;
    const reactions = parseReactionRules(`${where}.submissionRules.reactions`, rules.reactions, commentRules);
    checkMinMax(where, 'posts', postRules);
    checkMinMax(where, 'comments', commentRules);
    return {
        type: 'group',
        id,
        path: `groups/${id}`,
        ...parseOwnBaseUrl(`${where}.baseUrl`, raw.baseUrl),
        ...common,
        topic: requireString(`${where}.topic`, raw.topic)!,
        acceptPosts: !postsDisabled,
        acceptComments: true,
        acceptMentions: false,
        posts: postRules,
        comments: commentRules,
        ...reactions,
        ...(icon ? { icon } : {}),
    };
}

// What feedComments and proxy entries share: everything but the feed's URLs. `extraKeys` are the entry's own keys.
function parseFeedSpace(where: string, id: string, raw: any, baseDir: string, extraKeys: string[]): SpaceConfig {
    checkId(where, id, where.split('.')[0]);
    const { rules, ...common } = commonFields(where, raw, [...COMMON_KEYS, 'websubToken', 'baseUrl', ...extraKeys], baseDir);
    const websubToken = requireString(`${where}.websubToken`, raw.websubToken, true);
    if (websubToken !== undefined && websubToken.length < 12) throw new ConfigError(`${where}.websubToken must have at least 12 characters`);
    for (const key of Object.keys(rules))
        if (!['general', 'comments', 'mentions', 'reactions'].includes(key))
            throw new ConfigError(`${where}.submissionRules: unknown key ${key}`);
    const general = checkRules(`${where}.submissionRules.general`, rules.general);
    const commentsDisabled = rules.comments === false;
    const comments = checkRules(`${where}.submissionRules.comments`, commentsDisabled ? undefined : rules.comments);
    if ('restricted' in general || 'restricted' in comments)
        throw new ConfigError(`${where}: restricted is only allowed in the posts of groups`);
    if ('maxDepth' in general)
        throw new ConfigError(`${where}: maxDepth is only allowed in submissionRules.comments`);
    if ('commentLimit' in general)
        throw new ConfigError(`${where}: commentLimit is only allowed in submissionRules.comments; it limits the comments per post, on all levels`);
    if (rules.mentions !== undefined && typeof rules.mentions != 'boolean')
        throw new ConfigError(`${where}.submissionRules.mentions must be a boolean`);
    const commentRules = { ...GENERAL_DEFAULTS, ...FEED_COMMENT_DEFAULTS, ...general, ...comments } as CommentRules;
    const reactions = parseReactionRules(`${where}.submissionRules.reactions`, rules.reactions, commentRules);
    checkMinMax(where, 'comments', commentRules);
    return {
        type: 'feed',
        id,
        path: `comments/${id}`,
        ...parseOwnBaseUrl(`${where}.baseUrl`, raw.baseUrl),
        ...common,
        topic: requireString(`${where}.topic`, raw.topic, true) ?? common.name,
        acceptPosts: false,
        acceptComments: !commentsDisabled,
        acceptMentions: rules.mentions === true,
        // Unused: feeds accept no posts.
        posts: { ...GENERAL_DEFAULTS, ...general },
        comments: commentRules,
        ...reactions,
        ...(websubToken ? { websubToken } : {}),
    };
}

function parseFeedComments(id: string, raw: any, baseDir: string): SpaceConfig {
    const where = `feedComments.${id}`;
    return { ...parseFeedSpace(where, id, raw, baseDir, ['feeds']), feeds: parseFeedUrls(`${where}.feeds`, raw.feeds) };
}

// proxy.<id>.source: a feed URL (JSON Feed if its path ends with .json, else RSS), or {rss, json} with one or both.
function parseProxySources(where: string, raw: any): Partial<Record<ProxyFormat, string>> {
    if (typeof raw == 'string') {
        const [url] = parseFeedUrls(where, [raw]);
        return { [/\.json$/i.test(new URL(url).pathname) ? 'json' : 'xml']: url };
    }
    if (!isPlainObject(raw) || !Object.keys(raw).length)
        throw new ConfigError(`${where} must be a feed URL or {rss, json} with the URL of each format`);
    for (const key of Object.keys(raw))
        if (key != 'rss' && key != 'json') throw new ConfigError(`${where}: unknown key ${key}, expected rss or json`);
    const url = (key: string) => raw[key] === undefined ? {} : { [key == 'rss' ? 'xml' : key]: parseFeedUrls(`${where}.${key}`, [raw[key]])[0] };
    return { ...url('rss'), ...url('json') };
}

const CHECK_PLACEHOLDERS = ['profile', 'feedName', 'proxyName'];

// proxy.<id>.restricted: {domains, checkUrl, cacheMinutes} with domains, checkUrl or both; false: not restricted (e.g. to
// override a template).
function parseRestricted(where: string, raw: any): RestrictedConfig | undefined {
    if (raw === undefined || raw === false) return undefined;
    if (!isPlainObject(raw)) throw new ConfigError(`${where} must be an object with domains or checkUrl, or false`);
    for (const key of Object.keys(raw))
        if (!['domains', 'checkUrl', 'cacheMinutes'].includes(key)) throw new ConfigError(`${where}: unknown key ${key}`);
    if (raw.domains === undefined && raw.checkUrl === undefined) throw new ConfigError(`${where} needs domains, checkUrl or both`);
    const checkUrl = requireString(`${where}.checkUrl`, raw.checkUrl, true);
    if (checkUrl) {
        const names = [...checkUrl.matchAll(/\{([^{}]*)\}/g)].map(m => m[1]);
        const unknown = names.find(n => !CHECK_PLACEHOLDERS.includes(n));
        if (unknown !== undefined) throw new ConfigError(`${where}.checkUrl: unknown placeholder {${unknown}}, expected {${CHECK_PLACEHOLDERS.join('}, {')}}`);
        // Without it, the answer would be the same for everybody.
        if (!names.includes('profile')) throw new ConfigError(`${where}.checkUrl must contain {profile}, the domain to check`);
        parseHttpUrl(`${where}.checkUrl`, checkUrl.replace(/\{\w+\}/g, 'x'));
    } else if (raw.cacheMinutes !== undefined)
        throw new ConfigError(`${where}.cacheMinutes is only for checkUrl`);
    const cacheMinutes = raw.cacheMinutes ?? DEFAULT_CHECK_CACHE_MINUTES;
    if (!Number.isInteger(cacheMinutes) || cacheMinutes < 1 || cacheMinutes > MAX_CHECK_CACHE_MINUTES)
        throw new ConfigError(`${where}.cacheMinutes must be a whole number of minutes from 1 to ${MAX_CHECK_CACHE_MINUTES}`);
    return { domains: parseModerators(`${where}.domains`, raw.domains), ...(checkUrl ? { checkUrl } : {}), cacheMinutes };
}

const PROXY_ADDITIONS: (keyof ProxyAdditions)[] = ['websub', 'comments', 'reactions', 'shares'];

function parseProxy(id: string, raw: any, baseDir: string, baseUrl: string): SpaceConfig {
    const where = `proxy.${id}`;
    const space = parseFeedSpace(where, id, raw, baseDir, ['source', 'pollMinutes', 'add', 'restricted']);
    const sources = parseProxySources(`${where}.source`, raw.source);
    const restricted = parseRestricted(`${where}.restricted`, raw.restricted);
    const addRaw = raw.add ?? {};
    if (!isPlainObject(addRaw)) throw new ConfigError(`${where}.add must be an object`);
    const add = {} as ProxyAdditions;
    for (const key of Object.keys(addRaw))
        if (!PROXY_ADDITIONS.includes(key as keyof ProxyAdditions)) throw new ConfigError(`${where}.add: unknown key ${key}`);
    for (const key of PROXY_ADDITIONS) {
        // Restricted Feeds: a restricted feed has no hub, whose subscribers would get the feed without proving who they
        // are
        add[key] = addRaw[key] ?? !(restricted && key == 'websub');
        if (typeof add[key] != 'boolean') throw new ConfigError(`${where}.add.${key} must be a boolean`);
    }
    if (restricted && add.websub) throw new ConfigError(`${where}: a restricted proxy can't have a hub (add.websub)`);
    // Only a domain can have access: its comments need the socialspec account.
    if (restricted) space.comments.requireSocialSpec = true;
    if (!add.websub && (space.websubToken || raw.pollMinutes !== undefined))
        throw new ConfigError(`${where}: websubToken and pollMinutes need the hub (add.websub)`);
    if (space.websubToken && raw.pollMinutes !== undefined)
        throw new ConfigError(`${where}: pollMinutes is only for proxies without websubToken, whose source is polled`);
    const poll = raw.pollMinutes ?? DEFAULT_POLL_MINUTES;
    if (!Number.isInteger(poll) || poll < 1 || poll > MAX_POLL_MINUTES)
        throw new ConfigError(`${where}.pollMinutes must be a whole number of minutes from 1 to ${MAX_POLL_MINUTES}`);
    const formats = (['xml', 'json'] as const).filter(f => sources[f]);
    return {
        ...space,
        feeds: [...formats.map(f => proxyUrl(space.baseUrl ?? baseUrl, id, f)), ...formats.map(f => sources[f]!)],
        proxy: { sources, ...(add.websub && !space.websubToken ? { pollMinutes: poll } : {}), add, ...(restricted ? { restricted } : {}) },
    };
}

const isPlainObject = (v: unknown): v is Record<string, any> => typeof v == 'object' && v !== null && !Array.isArray(v);

// `entry` on top of `template`: objects are merged key by key, everything else (arrays too) is replaced.
function withTemplate(template: any, entry: any): any {
    if (!isPlainObject(template) || !isPlainObject(entry)) return entry;
    const result: Record<string, any> = { ...template };
    for (const [key, value] of Object.entries(entry))
        result[key] = withTemplate(template[key], value);
    return result;
}

/**
 * A section of groups, feedComments or proxy. Its entry `default` is not a space but a template for all others:
 * each entry is merged on top of it.
 */
function parseSection(raw: any, name: string, parse: (id: string, raw: any) => SpaceConfig): Record<string, SpaceConfig> {
    if (raw === undefined) return {};
    if (!isPlainObject(raw)) throw new ConfigError(`${name} must be an object`);
    const { default: template, ...entries } = raw;
    if (template !== undefined && !isPlainObject(template)) throw new ConfigError(`${name}.default must be an object`);
    const result: Record<string, SpaceConfig> = {};
    for (const [id, value] of Object.entries(entries))
        result[id] = parse(id, withTemplate(template, value));
    return result;
}

export const IMAGE_TYPES: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    avif: 'image/avif',
    svg: 'image/svg+xml',
};

function readConfigFile(where: string, file: string, baseDir: string): Buffer {
    try {
        return readFileSync(path.resolve(baseDir, file));
    } catch (err: any) {
        throw new ConfigError(`${where}: cannot read ${file}: ${err.message}`);
    }
}

// An optional image file of the config, e.g. a forum's avatar.
function parseImage(where: string, raw: any, baseDir: string): ImageFile | undefined {
    const file = requireString(where, raw, true);
    if (!file) return undefined;
    const ext = path.extname(file).slice(1).toLowerCase();
    if (!IMAGE_TYPES[ext]) throw new ConfigError(`${where} must be an image file (${Object.keys(IMAGE_TYPES).join(', ')})`);
    return { ext, contentType: IMAGE_TYPES[ext], data: readConfigFile(where, file, baseDir) };
}

/** A forum's host: a host name without scheme, port or path, lower-case and in ASCII form; '*' stays. */
export function forumHost(host: string): string | undefined {
    if (host == '*') return host;
    if (!/^[^\s/:@?#*]+$/.test(host)) return undefined;
    const ascii = domainToASCII(host.toLowerCase().replace(/\.$/, ''));
    return /^[a-z0-9.-]+$/.test(ascii) ? ascii : undefined;
}

function parseForum(where: string, raw: any, groups: Record<string, SpaceConfig>, baseDir: string): ForumConfig {
    if (!isPlainObject(raw)) throw new ConfigError(`${where} must be an object`);
    for (const key of Object.keys(raw))
        if (!['host', 'name', 'description', 'avatar', 'banner', 'homepage', 'about', 'groups', 'theme', 'links', 'backup'].includes(key))
            throw new ConfigError(`${where}: unknown key ${key}`);
    const host = forumHost(requireString(`${where}.host`, raw.host)!);
    if (!host) throw new ConfigError(`${where}.host must be a host name, e.g. "forum.example.com", or "*" for all others`);
    const entries = raw.groups ?? Object.keys(groups);
    if (!Array.isArray(entries) || !entries.length)
        throw new ConfigError(`${where}.groups must be a non-empty array of group ids and feeds ({url, title})`);
    const boards = entries.map((entry, i) => typeof entry == 'string' ? { group: entry }
        : isPlainObject(entry) && 'group' in entry ? parseGroupBoard(`${where}.groups[${i}]`, entry) : parseExternalBoard(`${where}.groups[${i}]`, entry));
    const ids = boards.flatMap(b => 'group' in b ? [b.group] : []);
    boards.forEach((b, i) => {
        if ('group' in b && !groups[b.group]) throw new ConfigError(`${where}.groups[${i}]: unknown group ${b.group}`);
        const key = 'group' in b ? b.group : b.url;
        if (boards.findIndex(o => ('group' in o ? o.group : o.url) == key) != i) throw new ConfigError(`${where}.groups: ${key} is listed twice`);
    });
    const avatar = parseImage(`${where}.avatar`, raw.avatar, baseDir);
    const banner = parseImage(`${where}.banner`, raw.banner, baseDir);
    const homepageFile = requireString(`${where}.homepage`, raw.homepage, true);
    const aboutFile = requireString(`${where}.about`, raw.about, true);
    const themeFile = requireString(`${where}.theme`, raw.theme, true);
    if (themeFile && path.extname(themeFile).toLowerCase() != '.css') throw new ConfigError(`${where}.theme must be a CSS file`);
    return {
        host,
        name: requireString(`${where}.name`, raw.name)!,
        description: requireString(`${where}.description`, raw.description, true),
        avatar,
        ...(banner ? { banner } : {}),
        homepage: homepageFile && readConfigFile(`${where}.homepage`, homepageFile, baseDir).toString('utf8'),
        ...(aboutFile ? { about: readConfigFile(`${where}.about`, aboutFile, baseDir).toString('utf8') } : {}),
        boards,
        groups: ids,
        ...(themeFile ? { theme: readConfigFile(`${where}.theme`, themeFile, baseDir).toString('utf8') } : {}),
        links: parseForumLinks(`${where}.links`, raw.links),
        backups: parseBackup(`${where}.backup`, raw.backup, host),
    };
}

// The URL of the forum's backup file, or an array of them. A file on the forum's own domain would be lost with it.
function parseBackup(where: string, raw: any, host: string): string[] {
    if (raw === undefined) return [];
    const urls = (Array.isArray(raw) ? raw : [raw]).map(value => {
        const url = new URL(parseHttpUrl(where, value));
        if (url.protocol != 'https:' || url.username || url.password || url.hash)
            throw new ConfigError(`${where} must be an https URL without user name, password or #`);
        if (`.${url.hostname.replace(/\.$/, '')}`.endsWith(`.${host}`))
            throw new ConfigError(`${where} must be on another domain than the forum: on ${host}, it would be lost with it`);
        return url.href;
    });
    if (new Set(urls).size < urls.length) throw new ConfigError(`${where}: a URL is listed twice`);
    return urls;
}

// An absolute http(s) URL, normalized.
function parseHttpUrl(where: string, raw: any): string {
    const value = requireString(where, raw)!;
    let parsed: URL | undefined;
    try {
        parsed = new URL(value);
    } catch { }
    if (parsed?.protocol != 'http:' && parsed?.protocol != 'https:') throw new ConfigError(`${where} must be an absolute http(s) URL`);
    return parsed.href;
}

// The forum's profile links: { url, title? } for a web page, { profile, title? } for another domain's profile.
function parseForumLinks(where: string, raw: any): ForumLink[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new ConfigError(`${where} must be an array of links ({url, title} or {profile, title})`);
    const links = raw.map((entry, i): ForumLink => {
        const at = `${where}[${i}]`;
        if (!isPlainObject(entry)) throw new ConfigError(`${at} must be an object: {url, title} or {profile, title}`);
        for (const key of Object.keys(entry))
            if (!['url', 'profile', 'title'].includes(key)) throw new ConfigError(`${at}: unknown key ${key}`);
        if ((entry.url === undefined) == (entry.profile === undefined)) throw new ConfigError(`${at} needs either url or profile`);
        const title = requireString(`${at}.title`, entry.title, true);
        if (entry.url !== undefined) return { kind: 'web', href: parseHttpUrl(`${at}.url`, entry.url), ...(title ? { title } : {}) };
        const domain = forumHost(requireString(`${at}.profile`, entry.profile)!.replace(/^https:\/\//i, '').replace(/\/$/, ''));
        if (!domain || domain == '*') throw new ConfigError(`${at}.profile must be a domain, e.g. "example.com"`);
        return { kind: 'profile', href: `https://${domain}/`, ...(title ? { title } : {}) };
    });
    // Site Profiles: each URL once, and each domain once; a web page may be at the root of a domain that is also a
    // profile link
    links.forEach((l, i) => {
        if (links.findIndex(o => o.kind == l.kind && o.href == l.href) != i)
            throw new ConfigError(`${where}: ${l.kind == 'web' ? l.href : l.href.slice(8, -1)} is listed twice`);
    });
    return links;
}

// A group with the title it has on the forum, e.g. "Announcements" for "Two Waves Announcements": {group, title?}.
function parseGroupBoard(where: string, raw: Record<string, any>): ForumBoard {
    for (const key of Object.keys(raw))
        if (!['group', 'title'].includes(key)) throw new ConfigError(`${where}: unknown key ${key}`);
    const title = requireString(`${where}.title`, raw.title, true);
    return { group: requireString(`${where}.group`, raw.group)!, ...(title ? { title } : {}) };
}

// A feed on another server as a board: {url, title, format?, posting?}. The title is required, since the
// forum lists the feed without fetching it.
function parseExternalBoard(where: string, raw: any): ExternalBoard {
    if (!isPlainObject(raw)) throw new ConfigError(`${where} must be a group id, a group with a title ({group, title}) or a feed ({url, title})`);
    for (const key of Object.keys(raw))
        if (!['url', 'title', 'format', 'posting'].includes(key)) throw new ConfigError(`${where}: unknown key ${key}`);
    const url = parseHttpUrl(`${where}.url`, raw.url);
    const format = requireString(`${where}.format`, raw.format, true);
    if (format !== undefined && !FEED_TYPES[format]) throw new ConfigError(`${where}.format must be json, rss or atom`);
    if (raw.posting !== undefined && raw.posting != 'open' && raw.posting != 'restricted')
        throw new ConfigError(`${where}.posting must be open or restricted`);
    return {
        url,
        title: requireString(`${where}.title`, raw.title)!,
        type: FEED_TYPES[format ?? (/\.json$/i.test(new URL(url).pathname) ? 'json' : 'rss')],
        ...(raw.posting ? { posting: raw.posting } : {}),
    };
}

// `ui`: the directory of a rssmention-ui build, relative to the config file.
function parseUi(raw: any, baseDir: string): UiConfig | undefined {
    const dir = requireString('ui', raw, true);
    if (!dir) return undefined;
    const read = (file: string) => readConfigFile('ui', path.join(dir, file), baseDir);
    return { indexHtml: read(UI_FILES.indexHtml), script: read(UI_FILES.script), style: read(UI_FILES.style) };
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

// `websub: false` turns the hub off; an object may set enabled, maxSubscribers and trustedDomains.
function parseWebSub(raw: any): WebSubConfig {
    if (raw === false) raw = { enabled: false };
    raw ??= {};
    if (!isPlainObject(raw)) throw new ConfigError('websub must be an object or false');
    for (const key of Object.keys(raw))
        if (!['enabled', 'maxSubscribers', 'trustedDomains'].includes(key)) throw new ConfigError(`websub: unknown key ${key}`);
    const { enabled = true, maxSubscribers = DEFAULT_MAX_SUBSCRIBERS, trustedDomains = TRUSTED_READERS } = raw;
    if (typeof enabled != 'boolean') throw new ConfigError('websub.enabled must be a boolean');
    if (!Number.isInteger(maxSubscribers) || maxSubscribers < 0 || maxSubscribers > MAX_SUBSCRIBERS)
        throw new ConfigError(`websub.maxSubscribers must be a whole number from 0 to ${MAX_SUBSCRIBERS}`);
    if (!Array.isArray(trustedDomains)) throw new ConfigError('websub.trustedDomains must be an array of domains');
    return {
        enabled,
        maxSubscribers,
        trustedDomains: trustedDomains.map((d, i) => {
            const domain = typeof d == 'string' && domainToASCII(d.trim().toLowerCase().replace(/^\*?\./, '').replace(/\.$/, ''));
            if (!domain || !DOMAIN.test(domain)) throw new ConfigError(`websub.trustedDomains[${i}] must be a domain, e.g. "feedly.com"`);
            return domain;
        }),
    };
}

// `dashboard: { url, access? }`. The URL is an origin; http only for localhost, when testing.
function parseDashboard(raw: any): DashboardConfig | undefined {
    if (raw === undefined) return undefined;
    if (!isPlainObject(raw)) throw new ConfigError('dashboard must be an object');
    for (const key of Object.keys(raw))
        if (!['url', 'access', 'recentFetchers'].includes(key)) throw new ConfigError(`dashboard: unknown key ${key}`);
    const { recentFetchers = DEFAULT_RECENT_FETCHERS } = raw;
    if (!Number.isInteger(recentFetchers) || recentFetchers < 0 || recentFetchers > MAX_RECENT_FETCHERS)
        throw new ConfigError(`dashboard.recentFetchers must be a whole number from 0 to ${MAX_RECENT_FETCHERS}`);
    let url: URL | undefined;
    try {
        url = new URL(requireString('dashboard.url', raw.url)!);
    } catch { }
    const local = url && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!url || !(url.protocol == 'https:' || url.protocol == 'http:' && local) || url.pathname != '/' || url.search || url.hash || url.username)
        throw new ConfigError('dashboard.url must be the https URL of a host of its own, e.g. "https://dashboard.example.com" (http only for localhost)');
    return { origin: url.origin, host: url.hostname.replace(/^\[|\]$/g, ''), recentFetchers, ...(raw.access !== undefined ? { access: parseAccess(raw.access) } : {}) };
}

function parseAccess(raw: any): AccessConfig {
    if (!isPlainObject(raw)) throw new ConfigError('dashboard.access must be an object: { teamDomain, aud }');
    if (raw.emails !== undefined)
        throw new ConfigError('dashboard.access.emails is gone: add the people who sign in with Cloudflare Access on the dashboard\'s People page');
    for (const key of Object.keys(raw))
        if (!['teamDomain', 'aud'].includes(key)) throw new ConfigError(`dashboard.access: unknown key ${key}`);
    const team = requireString('dashboard.access.teamDomain', raw.teamDomain)!.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\/$/, '');
    if (!DOMAIN.test(team)) throw new ConfigError('dashboard.access.teamDomain must be your Access team domain, e.g. "acme.cloudflareaccess.com"');
    const aud = requireString('dashboard.access.aud', raw.aud)!.trim();
    if (!aud || aud.length > 256) throw new ConfigError('dashboard.access.aud must be the Application Audience (AUD) tag of the Access application');
    return { issuer: `https://${team}`, certsUrl: `https://${team}/cdn-cgi/access/certs`, aud };
}

const fail = (message: string): never => { throw new ConfigError(message); };

function parseForums(raw: any, groups: Record<string, SpaceConfig>, baseDir: string): ForumConfig[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new ConfigError('forums must be an array of forums');
    const forums = raw.map((f, i) => parseForum(`forums[${i}]`, f, groups, baseDir));
    forums.forEach((f, i) => {
        if (forums.findIndex(o => o.host == f.host) != i) throw new ConfigError(`forums[${i}]: the host ${f.host} has a forum already`);
    });
    return forums;
}

/**
 * Parses the config. `baseDir` is the directory that the files named in the config (the forums' avatar
 * and homepage, the groups' icons) are relative to, normally the config file's directory.
 */
export function parseConfig(text: string, env: NodeJS.ProcessEnv = process.env, baseDir = '.'): Config {
    let raw: any;
    try {
        raw = JSON5.parse(text);
    } catch (err: any) {
        throw new ConfigError('Config is not valid JSON5: ' + err.message);
    }
    const baseUrl = env.RSSMENTION_BASE_URL || raw.baseUrl;
    let parsedBase: URL;
    try {
        parsedBase = new URL(baseUrl);
    } catch {
        throw new ConfigError('baseUrl must be an absolute URL');
    }
    if (parsedBase.protocol != 'http:' && parsedBase.protocol != 'https:')
        throw new ConfigError('baseUrl must be a http(s) URL');
    const groups = parseSection(raw.groups, 'groups', (id, entry) => parseGroup(id, entry, baseDir));
    const feedComments = parseSection(raw.feedComments, 'feedComments', (id, entry) => parseFeedComments(id, entry, baseDir));
    const proxies = parseSection(raw.proxy, 'proxy', (id, entry) => parseProxy(id, entry, baseDir, baseUrl.replace(/\/+$/, '')));
    for (const id of Object.keys(proxies))
        if (Object.hasOwn(feedComments, id)) throw new ConfigError(`proxy.${id}: feedComments has an entry ${id} already; they share the ids below /comments`);
    Object.assign(feedComments, proxies);
    if (!Object.keys(groups).length && !Object.keys(feedComments).length)
        throw new ConfigError('At least one group, feedComments or proxy entry must be configured');
    if (raw.sendMentions !== undefined && typeof raw.sendMentions != 'boolean')
        throw new ConfigError('sendMentions must be a boolean');
    const forums = parseForums(raw.forum !== undefined ? fail('forum is now forums, an array of forums with a host each') : raw.forums, groups, baseDir);
    const dashboard = parseDashboard(raw.dashboard);
    // The dashboard answers every path of its host: no feed and no forum may be there.
    const taken = [baseUrl, ...[...Object.values(groups), ...Object.values(feedComments)].flatMap(s => s.baseUrl ?? [])].map(u => new URL(u).hostname);
    if (dashboard && [...taken, ...forums.map(f => f.host)].includes(dashboard.host))
        throw new ConfigError(`dashboard.url: the host ${dashboard.host} serves feeds or a forum; the dashboard needs a host of its own`);
    return {
        port: Number(env.RSSMENTION_PORT) || raw.port || 3040,
        baseUrl: baseUrl.replace(/\/+$/, ''),
        varDir: env.RSSMENTION_VAR || raw.varDir || './var',
        sendMentions: raw.sendMentions ?? true,
        moderators: parseModerators('moderators', raw.moderators),
        groups,
        feedComments,
        forums,
        ...(raw.ui !== undefined ? { ui: parseUi(raw.ui, baseDir) } : {}),
        websub: parseWebSub(raw.websub),
        ...(dashboard ? { dashboard } : {}),
    };
}

export function loadConfig(file = process.env.RSSMENTION_CONFIG || './rssmention.json5'): Config {
    return parseConfig(readFileSync(file, 'utf8'), process.env, path.dirname(file));
}

/** All groups and feeds whose comments the config has. */
export const allSpaces = (config: Config) => [...Object.values(config.groups), ...Object.values(config.feedComments)];

/** Whether the domain `host` may moderate `space`, as one of its moderators or a global one. */
export function isModerator(space: SpaceConfig, host: string): boolean {
    return space.moderators.includes(host) || getConfig().moderators.includes(host);
}

// The active configuration. Set once at startup (or by tests).
let currentConfig: Config | undefined;

export function setConfig(config: Config) {
    currentConfig = config;
}

export function getConfig(): Config {
    if (!currentConfig) throw new Error('Config not initialized');
    return currentConfig;
}
