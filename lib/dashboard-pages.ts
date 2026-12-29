// The HTML of the dashboard's pages (handler/dashboard.ts), in the style of Masthead's pages.ts.
import { Config, SpaceConfig } from './config';
import { escapeHtml as h } from './content';
import { DASHBOARD_FAVICON } from './dashboard-assets';
import { Member, ROLE_NAMES } from './dashboard-store';
import { Counts, UserAgentFetches } from './stats';

export interface Page {
    status: number;
    html: string;
}

// The signed-in member, for the navigation.
export type Viewer = Pick<Member, 'id' | 'name' | 'role'>;

export interface PageOptions {
    // signed-in pages: the member and the path of the current page
    member?: Viewer;
    current?: string;
    status?: number;
}

const icons = {
    account: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21c0-9 16-9 16 0',
    posts: 'M4 4a16 16 0 0 1 16 16M4 10a10 10 0 0 1 10 10M7 18.5a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
    replies: 'M5 6H2v15l4-3h10v-2M7 3h15v13l-4-3H7zM11 8h7',
    published: 'M7 18 3 21V7q0-4 4-4h10q4 0 4 4v7q0 4-4 4zM8 10l3 3 5-6',
    subscriptions: 'M3 18h18l-2-4v-4a7 7 0 0 0-14 0v4zM10 21q2 2 4 0M12 2v1',
};
type Icon = keyof typeof icons;
const icon = (name: Icon) =>
    `<svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[name]}"/></svg>`;

const NAV: [string, string][] = [['/', 'Overview'], ['/config', 'Configuration'], ['/people', 'People']];

export function page(title: string, body: string, o: PageOptions = {}): Page {
    const nav = !o.member ? '' : `<nav aria-label="Dashboard">
${NAV.map(([href, label]) => `<a href="${href}"${href == o.current ? ' aria-current="page"' : ''}>${label}</a>`).join('\n')}
</nav>
<form method="post" action="/logout"><a href="/account"${o.current == '/account' ? ' aria-current="page"' : ''}>${icon('account')}${h(o.member.name)}</a> <button>Sign out</button></form>`;
    return {
        status: o.status ?? 200,
        html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin">
<meta name="robots" content="noindex">
<title>${h(title)} · rssmention</title>
<link rel="icon" type="image/svg+xml" href="${DASHBOARD_FAVICON}">
<link rel="stylesheet" href="/dashboard.css">
</head>
<body>
<header>
<a class="brand" href="/">rssmention</a>
${nav}
</header>
<main>
${body}
</main>
<script src="/dashboard.js" defer></script>
</body>
</html>
`,
    };
}

export const alert = (message?: string) => message ? `<p role="alert">${h(message)}</p>` : '';
export const status = (message?: string) => message ? `<p role="status">${h(message)}</p>` : '';

export const errorPage = (title: string, message: string, code = 400, member?: Viewer) =>
    page(title, `<h1>${h(title)}</h1>\n${alert(message)}`, { status: code, member });

// A date for people, in UTC.
export const when = (d: number | string) => new Date(d).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// JSON for the page script.
const jsonScript = (id: string, value: unknown) =>
    `<script type="application/json" id="${id}">${JSON.stringify(value).replace(/</g, '\\u003c')}</script>`;

const NEEDS_SCRIPT = '<noscript><p role="alert">Passkeys need JavaScript. Turn it on for this page.</p></noscript>';

export const hidden = (fields: Record<string, string>) =>
    Object.entries(fields).map(([k, v]) => `<input type="hidden" name="${h(k)}" value="${h(v)}">`).join('');

// A button that creates a passkey (dashboard.js) and sends the form with the result in `passkey_registration`.
export const passkeyCreate = (options: object, label: string) => `${jsonScript('passkey-create-options', options)}
<input type="hidden" name="passkey_registration" value="">
<p><button type="button" data-passkey-create>${h(label)}</button></p>
${NEEDS_SCRIPT}`;

// The options of the page's `data-passkey-get` buttons, which send the form with the assertion in `passkey`.
export const passkeyGetOptions = (options: object) => `${jsonScript('passkey-get-options', options)}\n${NEEDS_SCRIPT}`;
// A form whose button asks for a passkey and sends it, with the assertion: to sign in, or to confirm a change.
export const passkeyGetButton = (label: string, fields: Record<string, string>, cls = '', body = '', action = '') =>
    `<form method="post"${action ? ` action="${h(action)}"` : ''}${cls ? ` class="${cls}"` : ''}>${hidden(fields)}${body}<input type="hidden" name="passkey" value=""><button type="button" data-passkey-get>${h(label)}</button></form>`;

// ---- setup, recovery, sign-in ----

const secretForm = (step: string, label: string) => `<form method="post">
${hidden({ step })}
<p><label>${h(label)} <input type="password" name="secret" autocomplete="off" required></label></p>
<p><button>Continue</button></p>
</form>`;

export const setupSecretPage = (error?: string, name = '') => page('Set up the dashboard', `<div class="login">
<h1>Set up the dashboard</h1>
<p>You become its first admin. Enter your name and the bootstrap secret (<code>RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET</code>), then create the passkey you sign in with.</p>
${alert(error)}
<form method="post">
${hidden({ step: 'secret' })}
<p><label>Your name <input name="name" value="${h(name)}" maxlength="100" autocomplete="name" required></label></p>
<p><label>Bootstrap secret <input type="password" name="secret" autocomplete="off" required></label></p>
<p><button>Continue</button></p>
</form>
</div>`, { status: error ? 400 : 200 });

export const createPasskeyPage = (title: string, text: string, fields: Record<string, string>, options: object, error?: string) => page(title, `<div class="login">
<h1>${h(title)}</h1>
<p>${h(text)}</p>
${alert(error)}
<form method="post">
${hidden(fields)}
${passkeyCreate(options, 'Create the passkey')}
</form>
</div>`, { status: error ? 400 : 200 });

export const recoverSecretPage = (error?: string) => page('Recover access', `<div class="login">
<h1>Recover access</h1>
<p>An admin lost their passkeys? Enter the recovery secret (<code>RSSMENTION_DASHBOARD_RECOVERY_SECRET</code>), choose the admin and create a new passkey. It replaces all of theirs.</p>
${alert(error)}
${secretForm('secret', 'Recovery secret')}
</div>`, { status: error ? 400 : 200 });

export const recoverMemberPage = (token: string, admins: Member[], error?: string) => page('Recover access', `<div class="login">
<h1>Recover access</h1>
<p>Whose passkeys do you replace?</p>
${alert(error)}
<form method="post">
${hidden({ step: 'member', recover: token })}
<fieldset><legend>Admin</legend>
${admins.map((m, i) => `<p><label><input type="radio" name="member" value="${h(m.id)}"${i ? '' : ' checked'}> ${h(m.name)}</label></p>`).join('\n')}
</fieldset>
<p><button>Continue</button></p>
</form>
</div>`, { status: error ? 400 : 200 });

export const recoveredPage = () => page('Access recovered', `<div class="login">
<h1>Access recovered</h1>
<p role="status">The new passkey replaces all others of the admin, and their sessions ended. Remove the recovery secret from the environment now: each value works only once anyway.</p>
<p><a href="/login">Sign in</a></p>
</div>`);

export interface LoginOptions {
    error?: string;
    // the request passed Cloudflare Access as a member's email
    accessEmail?: string;
    // the request passed Cloudflare Access as an email that is no member's
    strangerEmail?: string;
    signedOut?: boolean;
}

export const loginPage = (passkeyOptions: object | undefined, o: LoginOptions) => page('Sign in', `<div class="login">
<h1>Sign in</h1>
<p class="muted">Open your rssmention dashboard to check activity and manage your team.</p>
${o.signedOut ? status('You are signed out.') : ''}
${alert(o.error)}
${passkeyOptions ? `${passkeyGetOptions(passkeyOptions)}\n${passkeyGetButton('Sign in with a passkey', { method: 'passkey' })}` : ''}
${o.accessEmail ? `<form method="post">${hidden({ method: 'access' })}<p><button>Continue as ${h(o.accessEmail)}</button></p></form>` : ''}
${o.strangerEmail ? `<p>Cloudflare Access signed you in as ${h(o.strangerEmail)}, but no member signs in with it. Ask an admin to add it.</p>` : ''}
${!passkeyOptions && !o.accessEmail && !o.strangerEmail ? '<p>Sign in through Cloudflare Access, with the email of a member.</p>' : ''}
</div>`, { status: o.error ? 400 : 200 });

// ---- overview ----

export interface SpaceStats {
    space: SpaceConfig;
    kind: 'group' | 'feed' | 'proxy';
    // undefined if this server doesn't serve the posts feed (a feed published elsewhere)
    posts?: Counts;
    comments: Counts;
    published: Counts;
    // undefined without a hub for the posts feed
    subscriptions?: number;
    // proxies: the sources whose last fetch failed
    sourceErrors?: { url: string, at: number, okAt?: number, error: string }[];
}

const sourceErrors = (r: SpaceStats) => r.sourceErrors?.map(e => `<p role="alert" class="fetch-error">The last fetch of the source failed, ${when(e.at)}: ${h(e.error)}
${e.okAt ? `Last success: ${when(e.okAt)}.` : 'No success since the start.'}</p>`).join('') ?? '';

const num = (n: number | undefined) => n === undefined ? '<td class="num zero">—</td>' : `<td class="num${n ? '' : ' zero'}">${n.toLocaleString('en-US')}</td>`;
const pair = (c: Counts | undefined) => num(c?.hour) + num(c?.day);
const sum = (rows: SpaceStats[], f: (r: SpaceStats) => Counts | undefined): Counts | undefined => {
    const cs = rows.map(f).filter(c => c) as Counts[];
    return cs.length ? { hour: cs.reduce((a, c) => a + c.hour, 0), day: cs.reduce((a, c) => a + c.day, 0) } : undefined;
};

export const spaceLink = (space: SpaceConfig) => `/config/${space.path}`;

const count = (n: number, label: string) => `${n.toLocaleString('en-US')} ${label}${n === 1 ? '' : 's'}`;

const metric = (symbol: Icon, label: string, value: number | undefined, period = 'Last 24 hours') =>
    `<div><dt>${icon(symbol)}${label}</dt><dd>${value?.toLocaleString('en-US') ?? '—'} <small>${period}</small></dd></div>`;

export function overviewPage(member: Viewer, config: Config, rows: SpaceStats[], hub: { total: number, max: number, enabled: boolean }, welcome?: string): Page {
    const subs = rows.map(r => r.subscriptions).filter(n => n !== undefined) as number[];
    const posts = sum(rows, r => r.posts), comments = sum(rows, r => r.comments), published = sum(rows, r => r.published);
    const spaces = (['group', 'feed', 'proxy'] as const).map(kind => {
        const n = rows.filter(r => r.kind === kind).length;
        return n && (kind === 'proxy' && n !== 1 ? `${n} proxies` : count(n, kind));
    }).filter(Boolean).join(' · ');
    const activity = (title: string, p?: Counts, c?: Counts, published?: Counts, subscriptions?: number) => `<tr>
<th scope="row">${title}<span class="periods" aria-hidden="true"><span>1h</span><span>24h</span></span></th>
${pair(p)}${pair(c)}${pair(published)}${num(subscriptions)}</tr>`;
    return page('Overview', `<div class="welcome">
<h1>Overview</h1>
<p>${h(config.baseUrl)}</p>
${spaces ? `<small>${spaces}</small>` : ''}
</div>
${status(welcome)}
<dl class="metrics" aria-label="Activity totals">
${metric('posts', 'Posts feed requests', posts?.day)}
${metric('replies', 'Comment feed requests', comments?.day)}
${metric('published', 'Comments published', published?.day)}
${metric('subscriptions', 'WebSub subscriptions', hub.enabled ? hub.total : undefined, hub.enabled ? 'Active now' : 'Hubs off')}
</dl>
<h2>Groups and feeds</h2>
${rows.length ? `<div class="table-wrap activity">
<table aria-label="Activity by group and feed">
<thead>
<tr><th rowspan="2" scope="col">Group or feed</th><th colspan="2" scope="colgroup">Posts feed requests</th><th colspan="2" scope="colgroup">Comment feed requests</th><th colspan="2" scope="colgroup">Comments published</th><th rowspan="2" scope="col" class="num">WebSub<br>subscriptions</th></tr>
<tr>${'<th scope="col" class="num">1h</th><th scope="col" class="num">24h</th>'.repeat(3)}</tr>
</thead>
<tbody>
${rows.map(r => activity(`<a href="${h(spaceLink(r.space))}">${h(r.space.name)}</a> <span class="kind ${r.kind}">${r.kind}</span><br><span class="note">${h(r.space.path)}</span>${sourceErrors(r)}`,
        r.posts, r.comments, r.published, r.subscriptions)).join('\n')}
</tbody>
<tfoot>${activity('Total', posts, comments, published, subs.length ? subs.reduce((a, n) => a + n, 0) : undefined)}</tfoot>
</table>
</div>` : '<p class="panel">No groups or feeds are configured yet. <a href="/config">View configuration</a></p>'}
<details class="guide">
<summary>How to read these numbers</summary>
<p>1h covers the last 60 minutes and 24h covers the last 24 hours. A dash means this server doesn’t serve that feed or has no hub for it.</p>
<p>Posts feed requests include group archives and proxied feeds. Comment feed requests cover replies to posts and comments.
Only answered requests count. Published comments exclude edits, reactions and mentions. Counts are stored in <code>stats.json</code>.</p>
<p>${hub.enabled ? `${count(hub.total, 'active subscription')} across all WebSub hubs. The limit is ${hub.max.toLocaleString('en-US')}. Trusted readers can exceed it.` : 'WebSub hubs are off (<code>websub: false</code>).'}</p>
</details>`, { member, current: '/' });
}

// ---- configuration ----

const SECRET_KEYS = new Set(['adminToken', 'websubToken', 'checkUrl']);
const LONG_TEXT = 160;

function isImage(v: any): v is { ext: string, contentType: string, data: Buffer } {
    return v && typeof v == 'object' && Buffer.isBuffer(v.data) && typeof v.contentType == 'string';
}

const size = (bytes: number) => bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`;

// Any value of the parsed config, for people: objects as nested lists, secrets hidden, files by their size.
export function renderValue(value: unknown, key?: string): string {
    if (key && SECRET_KEYS.has(key)) return value ? '<span class="secret">set (hidden)</span>' : '<span class="muted">not set</span>';
    if (value === undefined || value === null) return '<span class="muted">—</span>';
    if (typeof value == 'boolean') return value ? 'yes' : 'no';
    if (typeof value == 'number') return String(value);
    if (typeof value == 'string')
        return value.length > LONG_TEXT || value.includes('\n')
            ? `<details><summary>${h(value.slice(0, 60).split('\n')[0])}… (${value.length} characters)</summary><pre>${h(value)}</pre></details>`
            : /^https?:\/\//.test(value) ? `<a href="${h(value)}">${h(value)}</a>` : h(value);
    if (Buffer.isBuffer(value)) return h(size(value.length));
    if (isImage(value)) return `${h(value.contentType)}, ${h(size(value.data.length))}`;
    if (Array.isArray(value)) {
        if (!value.length) return '<span class="muted">none</span>';
        if (value.every(v => typeof v != 'object' || v === null)) return value.map(v => renderValue(v)).join(', ');
        return `<ul class="plain">${value.map(v => `<li>${renderValue(v)}</li>`).join('')}</ul>`;
    }
    const entries = Object.entries(value as Record<string, unknown>);
    if (!entries.length) return '<span class="muted">none</span>';
    return `<dl class="config">${entries.map(([k, v]) => `<dt>${h(k)}</dt><dd>${renderValue(v, k)}</dd>`).join('')}</dl>`;
}

const section = (title: string, body: string) => `<section>\n<h2>${h(title)}</h2>\n<div class="panel">${body}</div>\n</section>`;

export function configPage(member: Viewer, config: Config, kindOf: (s: SpaceConfig) => string): Page {
    const { groups, feedComments, forums, ui, dashboard, ...general } = config;
    const spaces = (list: SpaceConfig[]) => list.length
        ? `<ul class="plain">${list.map(s => `<li><a href="${h(spaceLink(s))}">${h(s.name)}</a> <span class="kind">${kindOf(s)}</span> <code>${h(s.path)}</code></li>`).join('')}</ul>`
        : '<span class="muted">none</span>';
    return page('Configuration', `<h1>Configuration</h1>
<p class="muted">These settings include the defaults and templates applied at startup. Tokens are hidden.</p>
${section('General', renderValue({ ...general, ui: ui ? 'rssmention-ui is served on the forums\' hosts' : undefined }))}
${section('Groups', spaces(Object.values(groups)))}
${section('Feeds and proxies', spaces(Object.values(feedComments)))}
${section('Forums', forums.length ? forums.map(f => `<h3>${h(f.name)} <code>${h(f.host)}</code></h3>${renderValue(f)}`).join('\n') : '<span class="muted">none</span>')}
${section('Dashboard', renderValue(dashboard))}`, { member, current: '/config' });
}

export interface SubscriberAgent {
    ua: string;
    subscriptions: number;
    // the latest subscription or renewal, ms since the epoch (undefined for subscriptions from before it was recorded)
    last?: number;
}

// Rows of a long list that the dashboard's script folds away (data-fold), behind a button that shows them.
export const FOLDED_ROWS = 8;

// Table rows, the ones after the first FOLDED_ROWS marked to be folded; without the script, all are shown.
const foldedRows = (rows: string[]) => rows.map((r, i) => i < FOLDED_ROWS ? r : r.replace(/^<tr>/, '<tr data-fold>')).join('\n');

function subscribersSection(agents: SubscriberAgent[]): string {
    return `<section>
<h2>WebSub subscribers of the posts feed</h2>
<p class="note">The user agents of the active subscriptions, as they sent their latest subscription request. Callbacks and addresses are not shown.</p>
${agents.length ? `<div class="table-wrap"><table>
<thead><tr><th scope="col">User agent</th><th scope="col" class="num">Subscriptions</th><th scope="col">Last subscribed or renewed</th></tr></thead>
<tbody>
${foldedRows(agents.map(a => `<tr><td>${a.ua ? `<code>${h(a.ua)}</code>` : '<span class="muted">none, or not recorded</span>'}</td>${num(a.subscriptions)}<td>${a.last ? when(a.last) : '<span class="muted">—</span>'}</td></tr>`))}
</tbody>
</table></div>` : '<p class="muted">No active subscriptions.</p>'}
</section>`;
}

export interface FetchersView {
    userAgents: UserAgentFetches[];
    // remembered fetchers, and how many are remembered at most
    count: number;
    max: number;
}

function fetchersSection(f: FetchersView): string {
    return `<section>
<h2>Recent fetchers of the posts feed</h2>
<p class="note">The last ${f.max.toLocaleString('en-US')} fetchers (user agent and address) are kept in memory, since the last start; ${f.count.toLocaleString('en-US')} so far.
Addresses are not shown: a user agent with several fetchers was used from several addresses.</p>
${f.userAgents.length ? `<div class="table-wrap"><table>
<thead><tr><th scope="col">User agent</th><th scope="col" class="num">Fetchers</th><th scope="col">Last fetch</th></tr></thead>
<tbody>
${foldedRows(f.userAgents.map(u => `<tr><td>${u.ua ? `<code>${h(u.ua)}</code>` : '<span class="muted">none</span>'}</td>${num(u.fetchers)}<td>${when(u.last)}</td></tr>`))}
</tbody>
</table></div>` : '<p class="muted">No fetches yet.</p>'}
</section>`;
}

export function spacePage(member: Viewer, space: SpaceConfig, kind: string, urls: [string, string | undefined][], fetchers?: FetchersView, subscribers?: SubscriberAgent[]): Page {
    const { name, ...rest } = space;
    return page(name, `<h1>${h(name)} <span class="kind">${h(kind)}</span></h1>
<p class="muted">The configuration of <code>${h(space.path)}</code>, with the defaults and the template (<code>default</code>) applied. Tokens are hidden.</p>
${fetchers ? fetchersSection(fetchers) : ''}
${subscribers ? subscribersSection(subscribers) : ''}
${section('Addresses', renderValue(Object.fromEntries(urls.filter(([, u]) => u))))}
${section('Settings', renderValue(rest))}
<p><a href="/config">All settings</a></p>`, { member, current: '/config' });
}

// ---- account ----

// How a member signs in, for tables.
export const signInText = (m: Member) => [m.passkeys.length || !m.access.length ? `${m.passkeys.length} passkey(s)` : '',
    ...m.access.map(a => `Access: ${h(a.email)}`)].filter(x => x).join(', ');

export interface AccountOptions {
    member: Member;
    method: string;
    // request options for confirming a change with one of the member's passkeys
    confirmOptions?: object;
    // the member signs in with Cloudflare Access only, and this request passed it: they may make their first passkey
    mayCreateFirst: boolean;
    sessions: number;
    message?: string;
    error?: string;
}

export function accountPage(o: AccountOptions): Page {
    const m = o.member, access = o.method.startsWith('access:') ? o.method.slice(7) : undefined;
    const ways = m.passkeys.length + m.access.length;
    return page('Your account', `<h1>Your account</h1>
${status(o.message)}
${alert(o.error)}
<p>Role: ${ROLE_NAMES[m.role]}. Member since ${when(m.createdAt)}. ${access ? `You are signed in with Cloudflare Access as ${h(access)}.` : 'You are signed in with a passkey.'}</p>
<section>
<h2>Name</h2>
<form method="post">
${hidden({ action: 'rename' })}
<p><label>Your name <input name="name" value="${h(m.name)}" maxlength="100" autocomplete="name" required></label></p>
<p><button>Save</button></p>
</form>
</section>
<section>
<h2>Passkeys</h2>
${o.confirmOptions ? `${passkeyGetOptions(o.confirmOptions)}\n<p>Adding or removing a passkey asks for one of your passkeys again.</p>` : ''}
${m.passkeys.length ? `<div class="table-wrap"><table>
<thead><tr><th scope="col">Passkey</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col">Actions</th></tr></thead>
<tbody>
${m.passkeys.map((p, i) => `<tr><th scope="row">Passkey ${i + 1}</th><td>${when(p.createdAt)}</td><td>${p.lastUsedAt ? when(p.lastUsedAt) : 'never'}</td>
<td>${ways > 1 ? passkeyGetButton('Remove', { action: 'remove-passkey', id: p.id }, 'inline') : 'Your only way to sign in'}</td></tr>`).join('\n')}
</tbody>
</table></div>
<p>${passkeyGetButton('Add a passkey', { action: 'add-passkey' })}</p>`
        : `<p>You have no passkey: you sign in with Cloudflare Access. Changes on the People page need one.</p>
${o.mayCreateFirst ? `<form method="post">${hidden({ action: 'first-passkey' })}<button>Make a passkey</button></form>` : '<p>Sign in through Cloudflare Access to make one.</p>'}`}
</section>
${m.access.length ? `<section>
<h2>Cloudflare Access</h2>
<ul class="plain">${m.access.map(a => `<li>${h(a.email)}, ${a.lastUsedAt ? `last used ${when(a.lastUsedAt)}` : 'not used yet'}</li>`).join('')}</ul>
<p class="note">Admins add and remove the addresses on the People page.</p>
</section>` : ''}
<section>
<h2>Sessions</h2>
<p>${o.sessions} active session(s). Signed in on a device you no longer have? End all your sessions but this one.</p>
<form method="post">${hidden({ action: 'end-sessions' })}<button>Sign out everywhere else</button></form>
</section>`, { member: m, current: '/account', status: o.error ? 400 : 200 });
}

export const addPasskeyPage = (member: Viewer, token: string, options: object, error?: string) => page('Add a passkey', `<h1>Add a passkey</h1>
<p>Create the new passkey now, on this device, a security key or a password manager.</p>
${alert(error)}
<form method="post">
${hidden({ action: 'register-passkey', add: token })}
${passkeyCreate(options, 'Create the new passkey')}
</form>
<p><a href="/account">Cancel</a></p>`, { member, current: '/account', status: error ? 400 : 200 });
