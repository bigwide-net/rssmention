// What the dashboard's handlers share: responses, forms, sessions and passkey confirmations.
import express from 'express';
import { accessEmail } from '../lib/access';
import { DashboardConfig, getConfig } from '../lib/config';
import * as ui from '../lib/dashboard-pages';
import * as store from '../lib/dashboard-store';
import { log as rootLog } from '../lib/log';
import { authenticationOptions, RelyingParty, verifyAssertion } from '../lib/passkeys';
import { time } from '../lib/server-common';

export const log = rootLog.sub('dashboard');

export type Req = express.Request;
export type Res = express.Response;

export const SESSION_COOKIE = '__Host-rssmention_dashboard';
// How long a setup, recovery, invitation page or adding of a passkey that has started stays valid.
export const FLOW_TTL = 30 * 60_000;
export const MAX_NAME = 100;

export const dashboard = () => getConfig().dashboard!;
export const relyingParty = (d: DashboardConfig = dashboard()): RelyingParty => ({ id: d.host, name: `rssmention ${d.host}`, origin: d.origin });
// The passkeys' user: the member's id stays the same for all their passkeys.
export const passkeyUser = (m: { id: string, name: string }) => ({ id: m.id, name: `${m.name} (${dashboard().host})` });

const SECURITY_HEADERS = {
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
        "form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

export function send(res: Res, p: ui.Page) {
    res.status(p.status).set({ ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' }).send(p.html);
}

export function seeOther(res: Res, location: string, cookie?: string) {
    res.status(303).set({ 'Cache-Control': 'no-store', Location: location, ...(cookie ? { 'Set-Cookie': cookie } : {}) }).end();
}

export const notFound = (res: Res) => send(res, ui.errorPage('Not found', 'This page does not exist.', 404));

// A form field as a string, trimmed; empty if missing or repeated.
export const field = (req: Req, name: string): string => typeof req.body?.[name] == 'string' ? req.body[name].trim() : '';

export function cookie(req: Req, name: string): string | undefined {
    const header = req.headers.cookie ?? '';
    if (header.length > 4096) return undefined;
    for (const part of header.split(';')) {
        const [k, ...v] = part.trim().split('=');
        if (k == name) return v.join('=');
    }
    return undefined;
}

export const sessionCookie = (id: string) => `${SESSION_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${store.SESSION_TTL / 1000}`;
export const clearedCookie = `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

// The email of a request that passed Cloudflare Access, if it is configured.
export const accessOf = (req: Req) => accessEmail(req.headers, dashboard().access);

// A signed-in request: the session's id, the session and its member.
export interface Ctx {
    req: Req;
    res: Res;
    id: string;
    session: store.Session;
    member: store.Member;
}

// The session of the request, if it has a valid one. A Cloudflare Access session ends when its email is no longer
// the member's, or Access is no longer configured.
export async function currentSession(req: Req): Promise<Omit<Ctx, 'req' | 'res'> | undefined> {
    const id = cookie(req, SESSION_COOKIE);
    const found = id && id.length <= 64 ? await store.session(id) : undefined;
    if (!id || !found) return undefined;
    const { session, member } = found;
    if (session.method.startsWith('access:') && (!dashboard().access || !member.access.some(a => `access:${a.email}` == session.method))) return undefined;
    return { id, session, member };
}

// Forms are sent only by the dashboard's own pages. The cookie is SameSite=Lax, so other sites can't send it with a
// POST anyway; checking Origin as well costs nothing.
export function originOk(req: Req): boolean {
    const o = req.headers.origin;
    return !o || o == dashboard().origin;
}

// Request options for confirming a change with one of the member's passkeys; undefined without passkeys.
export const confirmOptions = (m: store.Member) => authenticationOptions(relyingParty(), m.passkeys, store.challengeStore('confirm'));

// Checks the confirmation of a change: a fresh assertion (`passkey`) with one of the member's own passkeys, so that a
// stolen session can't make changes.
export async function confirmed(c: Ctx): Promise<boolean> {
    const v = await verifyAssertion(field(c.req, 'passkey'), relyingParty(), c.member.passkeys, store.challengeStore('confirm'));
    if (v) await store.passkeyUsed(v.passkey.id, v.counter);
    return !!v;
}

export const NOT_CONFIRMED = 'The change was not confirmed with your passkey. Try again.';

// The signed steps of a flow: setup, recovery, an invitation, adding a passkey.
export interface FlowToken {
    t: 'setup' | 'recover' | 'join' | 'add';
    nonce: string;
    exp: number;
    // the member, or the new member's id: the passkey's user handle
    m?: string;
    // setup: the first admin's name; join: the invitation's hash
    name?: string;
    h?: string;
}

export const newFlow = (t: FlowToken['t'], extra: Partial<FlowToken> = {}, ttl = FLOW_TTL) =>
    store.signToken({ t, nonce: store.randomToken(16), exp: time.now().getTime() + ttl, ...extra } satisfies FlowToken);

export function flowOf(token: string, t: FlowToken['t']): FlowToken | undefined {
    const v = token.length <= 2048 ? store.verifyToken<FlowToken>(token) : undefined;
    return v?.t == t ? v : undefined;
}
