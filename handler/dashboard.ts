// The dashboard: a web interface on a host of its own (config `dashboard.url`), with the configuration and the usage
// of each group and feed, for the members of the team. Sign-in works as in Masthead: passkeys only, no passwords, and
// optionally Cloudflare Access for members with an email. The first admin is made once at /setup with
// RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET; admins invite others (handler/dashboard-people.ts). An admin's lost passkeys
// are replaced at /recover while RSSMENTION_DASHBOARD_RECOVERY_SECRET is set. A session is a host-only cookie
// (`__Host-`, HttpOnly, SameSite=Lax) with a random id.
import express from 'express';
import { allSpaces, Config, getConfig, SpaceConfig } from '../lib/config';
import { DASHBOARD_CSS, DASHBOARD_JS } from '../lib/dashboard-assets';
import * as ui from '../lib/dashboard-pages';
import * as store from '../lib/dashboard-store';
import { authenticationOptions, registrationOptions, verifyAssertion, verifyRegistration } from '../lib/passkeys';
import { sourceStatus } from '../lib/proxy';
import { counts, fetcherCount, recentUserAgents } from '../lib/stats';
import { postsFeedUrl, proxyFeedUrl, spaceBaseUrl } from '../lib/urls';
import { feedHub, hubUrl, subscriptions } from '../lib/websub';
import {
    accessOf, clearedCookie, cookie, Ctx, currentSession, field, FLOW_TTL, flowOf, log, MAX_NAME, newFlow, notFound, originOk,
    passkeyUser, relyingParty, Req, Res, send, seeOther, SESSION_COOKIE, sessionCookie,
} from './dashboard-common';
import { account, invite, people } from './dashboard-people';
import { requestHost } from './forum';

export { SESSION_COOKIE };

const MIN_SECRET = 16;

// Checks a secret from a form against the configured one, with the rate limit of failed attempts. Returns an error.
function checkSecret(given: string, secret: string, what: string): string | undefined {
    const delay = store.loginDelay();
    if (delay) return `Too many failed attempts. Try again in ${Math.ceil(delay / 60_000)} minute(s).`;
    if (!store.safeEqual(given, secret)) {
        store.loginFailed();
        return `Wrong ${what}.`;
    }
    store.loginSucceeded();
    return undefined;
}

// ---- setup, recovery, sign-in ----

// /setup: once, with the bootstrap secret, the first admin registers a passkey. Gone afterwards.
async function setup(req: Req, res: Res) {
    if (await store.hasMembers()) return notFound(res);
    const secret = process.env.RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET ?? '';
    if (secret.length < MIN_SECRET)
        return send(res, ui.errorPage('Setup not possible', `Set RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET (at least ${MIN_SECRET} characters) first, and restart rssmention.`, 503));
    if (req.method == 'GET') return send(res, ui.setupSecretPage());
    const passkeyPage = async (token: string, admin: { id: string, name: string }, error?: string) => send(res, ui.createPasskeyPage('Set up the dashboard',
        'Create the passkey you sign in with, on this device, a security key or a password manager.', { step: 'passkey', setup: token },
        await registrationOptions(relyingParty(), passkeyUser(admin), [], store.challengeStore('sign-in')), error));

    if (field(req, 'step') == 'secret') {
        const name = field(req, 'name');
        const error = checkSecret(field(req, 'secret'), secret, 'bootstrap secret')
            ?? (!name || name.length > MAX_NAME ? 'Enter your name, at most 100 characters.' : undefined);
        if (error) return send(res, ui.setupSecretPage(error, name));
        const admin = { id: store.randomToken(16), name };
        return passkeyPage(newFlow('setup', { m: admin.id, name }), admin);
    }
    const token = field(req, 'setup'), flow = flowOf(token, 'setup');
    if (!flow?.m || !flow.name) return send(res, ui.setupSecretPage('The setup has expired. Enter the bootstrap secret again.'));
    const passkey = await verifyRegistration(field(req, 'passkey_registration'), relyingParty(), store.challengeStore('sign-in'));
    if (typeof passkey == 'string') return passkeyPage(token, { id: flow.m, name: flow.name }, passkey);
    const admin = store.useNonce(flow.nonce, FLOW_TTL) ? await store.createFirstAdmin(flow.m, flow.name, passkey) : undefined;
    if (!admin) return notFound(res);
    log.info('The dashboard was set up by {0}', admin.name);
    seeOther(res, '/?welcome', sessionCookie(await store.createSession(admin.id, 'passkey')));
}

// /recover, only while the recovery secret is set: an admin who lost their passkeys registers a new one, which
// replaces them all. Each value of the secret works once.
async function recover(req: Req, res: Res) {
    const secret = process.env.RSSMENTION_DASHBOARD_RECOVERY_SECRET ?? '';
    if (secret.length < MIN_SECRET) return notFound(res);
    if (!await store.hasMembers()) return seeOther(res, '/setup');
    if (req.method == 'GET') return send(res, ui.recoverSecretPage());
    const used = async () => await store.recoveredWith() == store.hashToken(secret);
    const usedError = 'This recovery secret was used already. Set a new one to recover again.';
    const admins = (await store.members()).filter(m => m.role == 'admin');
    const passkeyPage = async (token: string, admin: store.Member, error?: string) => send(res, ui.createPasskeyPage('Recover access',
        `Create the new passkey of ${admin.name}. It replaces all of theirs.`, { step: 'passkey', recover: token },
        await registrationOptions(relyingParty(), passkeyUser(admin), [], store.challengeStore('sign-in')), error));

    const step = field(req, 'step');
    if (step == 'secret') {
        const error = checkSecret(field(req, 'secret'), secret, 'recovery secret') ?? (await used() ? usedError : undefined);
        return send(res, error ? ui.recoverSecretPage(error) : ui.recoverMemberPage(newFlow('recover'), admins));
    }
    const token = field(req, 'recover'), flow = flowOf(token, 'recover');
    if (!flow) return send(res, ui.recoverSecretPage('The recovery has expired. Enter the recovery secret again.'));
    if (step == 'member') {
        const admin = admins.find(m => m.id == field(req, 'member'));
        if (!admin) return send(res, ui.recoverMemberPage(token, admins, 'Choose an admin.'));
        return passkeyPage(newFlow('recover', { m: admin.id }), admin);
    }
    const admin = admins.find(m => m.id == flow.m);
    if (!admin) return send(res, ui.recoverSecretPage('The recovery has expired. Enter the recovery secret again.'));
    const passkey = await verifyRegistration(field(req, 'passkey_registration'), relyingParty(), store.challengeStore('sign-in'));
    if (typeof passkey == 'string') return passkeyPage(token, admin, passkey);
    if (await used() || !store.useNonce(flow.nonce, FLOW_TTL)) return send(res, ui.recoverSecretPage(usedError));
    await store.replacePasskeys(admin.id, passkey, store.hashToken(secret));
    log.warning('Dashboard access of {0} was recovered: their passkeys were replaced', admin.name);
    send(res, ui.recoveredPage());
}

// /login: with any member's passkey, or with Cloudflare Access. A request that passed Access as a member's email
// signs in at once, unless the member has just signed out (`?signed-out`): then a button continues as that email.
async function login(req: Req, res: Res) {
    if (!await store.hasMembers()) return seeOther(res, '/setup');
    const email = await accessOf(req);
    const accessMember = email ? await store.accessMember(email) : undefined;
    const page = async (error?: string) => send(res, ui.loginPage(
        await authenticationOptions(relyingParty(), await store.allPasskeys(), store.challengeStore('sign-in')),
        { error, accessEmail: accessMember && email, strangerEmail: accessMember ? undefined : email, signedOut: req.method == 'GET' && 'signed-out' in req.query }));
    const accessSignIn = async () => {
        await store.accessUsed(email!);
        seeOther(res, '/', sessionCookie(await store.createSession(accessMember!.id, `access:${email}`)));
    };
    if (req.method == 'GET') {
        if (await currentSession(req)) return seeOther(res, '/');
        if (accessMember && !('signed-out' in req.query)) return accessSignIn();
        return page();
    }
    if (field(req, 'method') == 'access')
        return accessMember ? accessSignIn() : page('Cloudflare Access did not sign you in as a member. Reload the page and try again.');
    const delay = store.loginDelay();
    if (delay) return page(`Too many failed attempts. Try again in ${Math.ceil(delay / 60_000)} minute(s).`);
    const all = await store.allPasskeys();
    const v = await verifyAssertion(field(req, 'passkey'), relyingParty(), all, store.challengeStore('sign-in'));
    if (!v) {
        store.loginFailed();
        return page('The passkey was not accepted. Try again, or use another passkey.');
    }
    store.loginSucceeded();
    await store.passkeyUsed(v.passkey.id, v.counter);
    seeOther(res, '/', sessionCookie(await store.createSession(v.passkey.memberId, 'passkey')));
}

// /logout: POST only, so that no link or image can sign a member out.
async function logout(req: Req, res: Res) {
    const id = cookie(req, SESSION_COOKIE);
    if (id && id.length <= 64) await store.deleteSession(id);
    seeOther(res, '/login?signed-out', clearedCookie);
}

// ---- the pages for members ----

export const kindOf = (s: SpaceConfig): ui.SpaceStats['kind'] => s.type == 'group' ? 'group' : s.proxy ? 'proxy' : 'feed';

// The URLs of the posts feeds whose subscribers count for the space: a group's posts feeds, or the topics of a
// feed's hub. Undefined without a hub.
function hubTopics(config: Config, space: SpaceConfig): string[] | undefined {
    if (!config.websub.enabled) return undefined;
    if (space.type == 'group') return (['json', 'xml'] as const).map(f => postsFeedUrl(config, space, f));
    return feedHub(config, space)?.topics;
}

// The sources of a proxy whose last fetch failed (since the start).
function sourceErrorsOf(space: SpaceConfig) {
    return Object.values(space.proxy!.sources).flatMap(url => {
        const s = sourceStatus(url!);
        return s?.error ? [{ url: url!, at: s.at, okAt: s.okAt, error: s.error }] : [];
    });
}

export async function spaceStats(config: Config): Promise<ui.SpaceStats[]> {
    const subs = config.websub.enabled ? await subscriptions() : [];
    return allSpaces(config).map(space => {
        const kind = kindOf(space), topics = hubTopics(config, space);
        return {
            space, kind,
            ...(kind != 'feed' ? { posts: counts(space.path, 'posts') } : {}),
            comments: counts(space.path, 'comments'),
            published: counts(space.path, 'published'),
            ...(topics ? { subscriptions: subs.filter(s => topics.includes(s.topic)).length } : {}),
            ...(space.proxy ? { sourceErrors: sourceErrorsOf(space) } : {}),
        };
    });
}

const WELCOME: Record<string, string> = {
    welcome: 'Welcome! The dashboard is set up, and you are its first admin.',
    joined: 'Welcome! You are a member now, and signed in with your new passkey.',
};

async function overview({ req, res, member }: Ctx) {
    const config = getConfig();
    const total = config.websub.enabled ? (await subscriptions()).length : 0;
    const welcome = Object.keys(WELCOME).find(k => k in req.query);
    send(res, ui.overviewPage(member, config, await spaceStats(config), { total, max: config.websub.maxSubscribers, enabled: config.websub.enabled },
        welcome && WELCOME[welcome]));
}

function spaceUrls(config: Config, space: SpaceConfig): [string, string | undefined][] {
    const base = spaceBaseUrl(config, space);
    const hub = space.type == 'group' ? config.websub.enabled ? hubUrl(config) : undefined : config.websub.enabled && feedHub(config, space)?.url;
    return [
        ...(space.type == 'group' ? [['Posts feed (JSON Feed)', postsFeedUrl(config, space, 'json')], ['Posts feed (RSS)', postsFeedUrl(config, space, 'xml')]] as [string, string][] : []),
        ...(space.proxy ? (['json', 'xml'] as const).filter(f => space.proxy!.sources[f]).map(f => [`Proxied feed (${f == 'json' ? 'JSON Feed' : 'RSS'})`, proxyFeedUrl(config, space, f)] as [string, string]) : []),
        ['Comment endpoint', space.acceptComments || space.acceptPosts ? `${base}/comment` : undefined],
        ['Mention endpoint', space.acceptMentions ? `${base}/mention` : undefined],
        ['Submissions element', `${base}/submissions.json`],
        ['Moderation queue', `${base}/queue.json`],
        ['WebSub hub', hub || undefined],
    ];
}

// The user agents of the active subscriptions of the space's posts feeds, the latest first. Undefined without a hub.
export async function subscriberAgents(config: Config, space: SpaceConfig): Promise<ui.SubscriberAgent[] | undefined> {
    const topics = hubTopics(config, space);
    if (!topics) return undefined;
    const byUa = new Map<string, ui.SubscriberAgent>();
    for (const s of await subscriptions()) {
        if (!topics.includes(s.topic)) continue;
        const ua = s.userAgent ?? '', e = byUa.get(ua) ?? { ua, subscriptions: 0 };
        e.subscriptions++;
        if (s.renewedAt && s.renewedAt > (e.last ?? 0)) e.last = s.renewedAt;
        byUa.set(ua, e);
    }
    return [...byUa.values()].sort((a, b) => (b.last ?? 0) - (a.last ?? 0));
}

const spacePage = (kind: 'groups' | 'comments') => async ({ req, res, member }: Ctx) => {
    const config = getConfig();
    const section = kind == 'groups' ? config.groups : config.feedComments;
    const id = String(req.params.id);
    if (!Object.hasOwn(section, id)) return notFound(res);
    const space = section[id];
    // Only groups and proxies serve a posts feed here.
    const max = config.dashboard!.recentFetchers;
    const fetchers = kindOf(space) != 'feed' && max ? { userAgents: recentUserAgents(space.path), count: fetcherCount(space.path), max } : undefined;
    send(res, ui.spacePage(member, space, kindOf(space), spaceUrls(config, space), fetchers, await subscriberAgents(config, space)));
};

// ---- routing ----

type Handler = (req: Req, res: Res) => Promise<void> | void;

// Only for members who are signed in; others are sent to /login.
const signedIn = (f: (c: Ctx) => Promise<void> | void): Handler => async (req, res) => {
    const current = await currentSession(req);
    if (!current) return seeOther(res, '/login');
    await f({ req, res, ...current });
};

// POSTs must come from the dashboard's pages.
const checked = (f: Handler): Handler => (req, res) => originOk(req) ? f(req, res) : send(res, ui.errorPage('Forbidden', 'This form can only be sent from the dashboard.', 403));

function router(): express.Router {
    const r = express.Router();
    r.get('/dashboard.css', (_req, res) => { res.set({ 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }).send(DASHBOARD_CSS); });
    r.get('/dashboard.js', (_req, res) => { res.set({ 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' }).send(DASHBOARD_JS); });
    r.get('/setup', setup);
    r.post('/setup', checked(setup));
    r.get('/recover', recover);
    r.post('/recover', checked(recover));
    r.get('/login', login);
    r.post('/login', checked(login));
    r.post('/logout', checked(logout));
    r.get('/invite', invite);
    r.post('/invite', checked(invite));
    r.get('/', signedIn(overview));
    r.get('/config', signedIn(({ res, member }) => send(res, ui.configPage(member, getConfig(), kindOf))));
    r.get('/config/groups/:id', signedIn(spacePage('groups')));
    r.get('/config/comments/:id', signedIn(spacePage('comments')));
    r.get('/people', signedIn(people));
    r.post('/people', checked(signedIn(people)));
    r.get('/account', signedIn(account));
    r.post('/account', checked(signedIn(account)));
    r.use((_req, res) => notFound(res));
    r.use(((err, _req, res, _next) => {
        log.exception(err);
        send(res, ui.errorPage('Error', 'Something went wrong. Try again.', 500));
    }) as express.ErrorRequestHandler);
    return r;
}

// Answers every request to the dashboard's host; the others go on to the feeds and forums.
export function dashboardMiddleware(): express.RequestHandler {
    const r = router();
    return (req, res, next) => {
        const d = getConfig().dashboard;
        if (!d || requestHost(req.headers as Record<string, string>) != d.host) return next();
        // Not for other origins: the feeds' CORS headers don't apply here.
        res.removeHeader('Access-Control-Allow-Origin');
        res.removeHeader('Access-Control-Expose-Headers');
        r(req, res, err => err ? next(err) : notFound(res));
    };
}
