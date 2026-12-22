// The state of the dashboard's sign-in, as Masthead keeps it: the members with their roles, passkeys and Cloudflare
// Access emails, the invitations and the sessions, in $RSSMENTION_VAR/dashboard.json. A session or an invitation is a
// random token; only its SHA-256 hash is stored. WebAuthn challenges, the nonces of the sign-in flows and failed
// sign-ins are kept in memory only: they live for minutes.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import path from 'path';
import { getConfig } from './config';
import { log as rootLog } from './log';
import { ChallengePurpose, ChallengeStore, Passkey } from './passkeys';
import { readJson, withGroupLock, writeJson } from './storage';
import { time } from './server-common';

export const SESSION_TTL = 30 * 24 * 3600_000;
export const INVITATION_TTL = 7 * 24 * 3600_000;
export const CHALLENGE_TTL = 10 * 60_000;
const MAX_CHALLENGES = 1000;
const LOGIN_WINDOW = 15 * 60_000;
const LOGIN_FREE_FAILURES = 5;

const log = rootLog.sub('dashboard');

// Admins manage the people; viewers see the dashboard.
export const ROLES = ['admin', 'viewer'] as const;
export type Role = typeof ROLES[number];
export const ROLE_NAMES: Record<Role, string> = { admin: 'Admin', viewer: 'Viewer' };

export interface StoredPasskey extends Passkey {
    createdAt: number;
    lastUsedAt?: number;
}

export interface AccessSignIn {
    email: string;
    addedAt: number;
    lastUsedAt?: number;
}

export interface Member {
    // also the user handle of the member's passkeys
    id: string;
    name: string;
    role: Role;
    createdAt: number;
    passkeys: StoredPasskey[];
    access: AccessSignIn[];
}

// How a session was started: with a passkey, or by Cloudflare Access for an email.
export type SessionMethod = 'passkey' | `access:${string}`;

export interface Session {
    hash: string;
    memberId: string;
    method: SessionMethod;
    createdAt: number;
    expiresAt: number;
}

// A link that makes a new member, or, with memberId, adds a passkey to a member.
export interface Invitation {
    hash: string;
    name: string;
    role: Role;
    memberId?: string;
    createdBy: string;
    createdAt: number;
    expiresAt: number;
}

interface State {
    members: Member[];
    sessions: Session[];
    invitations: Invitation[];
    // hash of the recovery secret that was used last: each value works once
    recoveredWith?: string;
}

// dashboard.json of the single admin, before members
interface StateV1 {
    userId: string;
    passkeys: StoredPasskey[];
    sessions: (Omit<Session, 'memberId'>)[];
    recoveredWith?: string;
}

const now = () => time.now().getTime();
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('base64url');

export function safeEqual(a: string, b: string): boolean {
    const x = Buffer.from(a), y = Buffer.from(b);
    return x.length == y.length && timingSafeEqual(x, y);
}

// ---- persisted state ----

const LOCK = '#dashboard';
const storePath = () => path.join(getConfig().varDir, 'dashboard.json');
let cache: { file: string, state: State } | undefined;

// The single admin of the first version becomes the first member, an admin, with the passkeys and passkey sessions.
function migrate(raw: State | StateV1 | undefined): State {
    if (!raw) return { members: [], sessions: [], invitations: [] };
    if ('members' in raw) return raw;
    if (!raw.passkeys.length) return { members: [], sessions: [], invitations: [], recoveredWith: raw.recoveredWith };
    const member: Member = { id: raw.userId, name: 'Admin', role: 'admin', createdAt: Math.min(...raw.passkeys.map(p => p.createdAt)), passkeys: raw.passkeys, access: [] };
    log.info('dashboard.json: the admin became the first member');
    return {
        members: [member],
        sessions: raw.sessions.filter(s => s.method == 'passkey').map(s => ({ ...s, memberId: member.id })),
        invitations: [],
        ...(raw.recoveredWith ? { recoveredWith: raw.recoveredWith } : {}),
    };
}

async function state(): Promise<State> {
    const file = storePath();
    if (cache?.file != file) cache = { file, state: migrate(await readJson<State | StateV1>(file)) };
    return cache.state;
}

// Changes the state and writes it, dropping expired sessions and invitations. Serialized.
function change<T>(fn: (s: State) => T): Promise<T> {
    return withGroupLock(LOCK, async () => {
        const s = await state();
        const result = fn(s);
        s.sessions = s.sessions.filter(x => x.expiresAt > now() && s.members.some(m => m.id == x.memberId));
        s.invitations = s.invitations.filter(i => i.expiresAt > now());
        await writeJson(storePath(), s);
        return result;
    });
}

// ---- members ----

export const members = async (): Promise<Member[]> => (await state()).members;
export const member = async (id: string) => (await state()).members.find(m => m.id == id);
export const hasMembers = async () => !!(await state()).members.length;

// All passkeys, with the member each belongs to.
export const allPasskeys = async () => (await state()).members.flatMap(m => m.passkeys.map(p => ({ ...p, memberId: m.id })));
export const memberOfPasskey = async (passkeyId: string) => (await state()).members.find(m => m.passkeys.some(p => p.id == passkeyId));

// The member who signs in with this Access email.
export const accessMember = async (email: string) => (await state()).members.find(m => m.access.some(a => a.email == email));

const newMember = (id: string, name: string, role: Role): Member => ({ id, name, role, createdAt: now(), passkeys: [], access: [] });

// The first admin, at the setup. Undefined if there are members already.
export const createFirstAdmin = (id: string, name: string, p: Passkey) => change(s => {
    if (s.members.length) return undefined;
    const m = { ...newMember(id, name, 'admin'), passkeys: [{ ...p, createdAt: now() }] };
    s.members.push(m);
    return m;
});

export const rename = (id: string, name: string) => change(s => {
    const m = s.members.find(x => x.id == id);
    if (m) m.name = name;
});

const adminLeft = (s: State, memberId: string, role?: Role) => role == 'admin' || s.members.some(m => m.id != memberId && m.role == 'admin');

// Changes a member's role. Returns an error if that would leave the dashboard without an admin.
export const setRole = (id: string, role: Role) => change(s => {
    const m = s.members.find(x => x.id == id);
    if (!m) return 'There is no such member.';
    if (!adminLeft(s, id, role)) return `${m.name} is the last admin. Make someone else an admin first.`;
    m.role = role;
    return undefined;
});

// Removes a member with their sessions and links. Refuses the last admin.
export const removeMember = (id: string) => change(s => {
    const m = s.members.find(x => x.id == id);
    if (!m) return 'There is no such member.';
    if (!adminLeft(s, id)) return `${m.name} is the last admin and can't be removed.`;
    s.members = s.members.filter(x => x != m);
    s.invitations = s.invitations.filter(i => i.memberId != id);
    return undefined;
});

// A member who signs in with Cloudflare Access only. Returns the member, or an error.
export const addAccessMember = (id: string, name: string, role: Role, email: string) => change(s => {
    if (s.members.some(m => m.access.some(a => a.email == email))) return `${email} signs in as a member already.`;
    const m = { ...newMember(id, name, role), access: [{ email, addedAt: now() }] };
    s.members.push(m);
    return m;
});

export const addAccessEmail = (id: string, email: string) => change(s => {
    const m = s.members.find(x => x.id == id);
    if (!m) return 'There is no such member.';
    if (s.members.some(x => x.access.some(a => a.email == email))) return `${email} signs in as a member already.`;
    m.access.push({ email, addedAt: now() });
    return undefined;
});

// Removes an Access email, and ends the sessions it started; never a member's last way to sign in.
export const removeAccessEmail = (id: string, email: string) => change(s => {
    const m = s.members.find(x => x.id == id);
    if (!m?.access.some(a => a.email == email)) return 'There is no such address.';
    if (m.access.length + m.passkeys.length < 2) return `This is the only way ${m.name} signs in. Remove the member instead.`;
    m.access = m.access.filter(a => a.email != email);
    s.sessions = s.sessions.filter(x => x.method != `access:${email}`);
    return undefined;
});

export const accessUsed = (email: string) => change(s => {
    const a = s.members.flatMap(m => m.access).find(x => x.email == email);
    if (a) a.lastUsedAt = now();
});

// ---- passkeys ----

export const addPasskey = (memberId: string, p: Passkey) => change(s => {
    const m = s.members.find(x => x.id == memberId);
    if (m) m.passkeys.push({ ...p, createdAt: now() });
    return !!m;
});

export const passkeyUsed = (id: string, counter: number) => change(s => {
    const p = s.members.flatMap(m => m.passkeys).find(x => x.id == id);
    if (p) Object.assign(p, { counter, lastUsedAt: now() });
});

// Removes a member's passkey, but never their last way to sign in. Returns whether it was removed.
export const removePasskey = (memberId: string, id: string) => change(s => {
    const m = s.members.find(x => x.id == memberId);
    if (!m?.passkeys.some(p => p.id == id) || m.passkeys.length + m.access.length < 2) return false;
    m.passkeys = m.passkeys.filter(p => p.id != id);
    return true;
});

// Recovery: the new passkey replaces all of the admin's others, and all their sessions end.
export const replacePasskeys = (memberId: string, p: Passkey, secretHash: string) => change(s => {
    const m = s.members.find(x => x.id == memberId);
    if (!m) return false;
    m.passkeys = [{ ...p, createdAt: now() }];
    s.sessions = s.sessions.filter(x => x.memberId != memberId);
    s.recoveredWith = secretHash;
    return true;
});

export const recoveredWith = async () => (await state()).recoveredWith;

// ---- invitations ----

// Makes an invitation (or, for a member, a passkey link). Returns its token; only the hash is stored.
export async function createInvitation(by: string, i: { name: string, role: Role, memberId?: string }): Promise<string> {
    const token = randomToken();
    await change(s => { s.invitations.push({ hash: hashToken(token), ...i, createdBy: by, createdAt: now(), expiresAt: now() + INVITATION_TTL }); });
    return token;
}

export const invitation = async (hash: string) => (await state()).invitations.find(i => i.hash == hash && i.expiresAt > now());
export const invitations = async () => (await state()).invitations.filter(i => i.expiresAt > now());
export const revokeInvitation = (hash: string) => change(s => { s.invitations = s.invitations.filter(i => i.hash != hash); });

// Uses an invitation, once: makes the member with `newId` and the passkey, or adds the passkey to the invited member.
// Returns the member, or undefined if the invitation is used, revoked or expired.
export const acceptInvitation = (hash: string, newId: string, p: Passkey) => change(s => {
    const i = s.invitations.find(x => x.hash == hash && x.expiresAt > now());
    if (!i) return undefined;
    s.invitations = s.invitations.filter(x => x != i);
    const passkey = { ...p, createdAt: now() };
    if (i.memberId) {
        const m = s.members.find(x => x.id == i.memberId);
        m?.passkeys.push(passkey);
        return m;
    }
    if (s.members.some(m => m.id == newId)) return undefined;
    const m = { ...newMember(newId, i.name, i.role), passkeys: [passkey] };
    s.members.push(m);
    return m;
});

// ---- sessions ----

// Starts a session. Returns its id, for the cookie.
export async function createSession(memberId: string, method: SessionMethod): Promise<string> {
    const id = randomToken();
    await change(s => { s.sessions.push({ hash: hashToken(id), memberId, method, createdAt: now(), expiresAt: now() + SESSION_TTL }); });
    return id;
}

// The session with this id and its member, if it is valid.
export async function session(id: string): Promise<{ session: Session, member: Member } | undefined> {
    const s = await state(), hash = hashToken(id);
    const found = s.sessions.find(x => x.hash == hash && x.expiresAt > now());
    const m = found && s.members.find(x => x.id == found.memberId);
    return found && m ? { session: found, member: m } : undefined;
}

export const deleteSession = (id: string) => change(s => { s.sessions = s.sessions.filter(x => x.hash != hashToken(id)); });

// Ends all of a member's sessions but the one with this id. Returns how many ended.
export const endOtherSessions = (memberId: string, id: string) => change(s => {
    const before = s.sessions.length;
    s.sessions = s.sessions.filter(x => x.memberId != memberId || x.hash == hashToken(id));
    return before - s.sessions.length;
});

export const sessionCount = async (memberId: string) => (await state()).sessions.filter(s => s.memberId == memberId && s.expiresAt > now()).length;

// ---- in memory: challenges, nonces, signed flow tokens, failed sign-ins ----

const challenges = new Map<string, { use: string, expiresAt: number }>();

// The challenges of `use` (sign-in, confirmations), kept apart so that one can't stand in for another.
export const challengeStore = (use: string): ChallengeStore => ({
    issue(purpose: ChallengePurpose) {
        const t = now();
        for (const [c, v] of challenges)
            if (v.expiresAt <= t || challenges.size >= MAX_CHALLENGES) challenges.delete(c);
        const challenge = randomToken();
        challenges.set(challenge, { use: `${use}:${purpose}`, expiresAt: t + CHALLENGE_TTL });
        return challenge;
    },
    take(challenge: string, purpose: ChallengePurpose) {
        const v = challenges.get(challenge);
        challenges.delete(challenge);
        return v?.use == `${use}:${purpose}` && v.expiresAt > now();
    },
});

const nonces = new Map<string, number>();

// True the first time a nonce is used within its lifetime.
export function useNonce(nonce: string, ttl: number): boolean {
    const t = now();
    for (const [n, exp] of nonces) if (exp <= t) nonces.delete(n);
    if (nonces.has(nonce)) return false;
    nonces.set(nonce, t + ttl);
    return true;
}

// Signs the steps of setup, recovery, invitations and adding a passkey. The key lives as long as the process.
const flowKey = randomBytes(32);

export function signToken<T extends { exp: number }>(value: T): string {
    const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${payload}.${createHmac('sha256', flowKey).update(payload).digest('base64url')}`;
}

export function verifyToken<T extends { exp: number }>(token: string): T | undefined {
    const [payload, mac, extra] = token.split('.');
    if (!payload || !mac || extra !== undefined || !safeEqual(mac, createHmac('sha256', flowKey).update(payload).digest('base64url'))) return undefined;
    try {
        const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as T;
        return value.exp > now() ? value : undefined;
    } catch {
        return undefined;
    }
}

let failures: number[] = [];

// How long sign-in is blocked, in ms: 5 failures in 15 minutes, then 1, 2, 4, … minutes, at most a day.
export function loginDelay(): number {
    const t = now();
    failures = failures.filter(f => f > t - 24 * 3600_000);
    const recent = failures.filter(f => f > t - LOGIN_WINDOW);
    if (recent.length < LOGIN_FREE_FAILURES) return 0;
    const delay = Math.min(60_000 * 2 ** Math.max(0, failures.length - LOGIN_FREE_FAILURES), 24 * 3600_000);
    return Math.max(0, recent[recent.length - 1] + delay - t);
}

export const loginFailed = () => { failures.push(now()); };
export const loginSucceeded = () => { failures = []; };

// For tests: forgets the state in memory, so that it is read again from the varDir.
export function resetDashboardStore(): void {
    cache = undefined;
    challenges.clear();
    nonces.clear();
    failures = [];
}
