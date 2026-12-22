// The members of the dashboard, as in Masthead: /people, where every member sees who is on the team and admins change
// it, each change confirmed with their passkey; /invite, where an invited person, or a member with a passkey link,
// registers a passkey; and /account, the member's own name, passkeys and sessions.
import { isEmail } from '../lib/access';
import * as ui from '../lib/dashboard-pages';
import * as pp from '../lib/dashboard-people-pages';
import * as store from '../lib/dashboard-store';
import { registrationOptions, verifyRegistration } from '../lib/passkeys';
import { time } from '../lib/server-common';
import {
    accessOf, confirmed, confirmOptions, Ctx, dashboard, field, FLOW_TTL, flowOf, log, MAX_NAME, newFlow, NOT_CONFIRMED, passkeyUser,
    relyingParty, Req, Res, send, seeOther, sessionCookie,
} from './dashboard-common';

const DONE: Record<string, string> = {
    role: 'The role was changed.', removed: 'The member was removed.', revoked: 'The link was revoked.',
    added: 'The member was added. They sign in with Cloudflare Access.', 'access-added': 'The address was added.',
    'access-removed': 'The address was removed, and the sessions it started ended.',
};

const roleOf = (req: Req): store.Role | undefined => store.ROLES.find(r => r == field(req, 'role'));
const nameOf = (req: Req) => {
    const name = field(req, 'name');
    return name && name.length <= MAX_NAME ? name : undefined;
};
const emailOf = (req: Req) => {
    const email = field(req, 'email').toLowerCase();
    return isEmail(email) ? email : undefined;
};

async function view(c: Ctx): Promise<pp.PeopleView> {
    return {
        viewer: c.member,
        members: await store.members(),
        invitations: c.member.role == 'admin' ? await store.invitations() : [],
        confirmOptions: c.member.role == 'admin' ? await confirmOptions(c.member) : undefined,
        access: !!dashboard().access,
        now: time.now().getTime(),
    };
}

// The People page, or the page of the member `memberId` for an admin.
async function peoplePage(c: Ctx, memberId: string | undefined, o: pp.PeopleOptions = {}) {
    const v = await view(c);
    const m = c.member.role == 'admin' && memberId ? v.members.find(x => x.id == memberId) : undefined;
    send(c.res, m ? pp.memberPage(v, m, o) : pp.peoplePage(v, o));
}

const linkUrl = (token: string) => `${dashboard().origin}/invite?t=${token}`;

export async function people(c: Ctx) {
    const { req, res } = c;
    if (req.method == 'GET') return peoplePage(c, typeof req.query.member == 'string' ? req.query.member : undefined, { message: DONE[String(req.query.done)] });
    if (c.member.role != 'admin') return send(res, ui.errorPage('Not allowed', 'Only admins change the people. Ask an admin.', 403, c.member));
    const action = field(req, 'action');
    const target = await store.member(field(req, 'member'));
    const back = (done: string) => seeOther(res, target && action != 'remove' ? `/people?member=${encodeURIComponent(target.id)}&done=${done}` : `/people?done=${done}`);
    const again = (o: pp.PeopleOptions) => peoplePage(c, target?.id, o);

    // Revoking only takes a link away: no confirmation.
    if (action == 'revoke') {
        await store.revokeInvitation(field(req, 'invitation'));
        return back('revoked');
    }
    if (!await confirmed(c)) return again({ error: NOT_CONFIRMED });
    const by = c.member.name;

    switch (action) {
        case 'invite': {
            const name = nameOf(req), role = roleOf(req);
            if (!name || !role) return again({ error: 'Enter the name of the person, at most 100 characters, and choose a role.' });
            const token = await store.createInvitation(c.member.id, { name, role });
            log.info('{0} invited {1} as {2}', by, name, role);
            return again({ link: { name, url: linkUrl(token), member: false } });
        }
        case 'add-access': {
            const name = nameOf(req), role = roleOf(req), email = emailOf(req);
            if (!dashboard().access) break;
            if (!name || !role || !email) return again({ error: 'Enter the name, the email address the person signs in to Cloudflare Access with, and a role.' });
            const added = await store.addAccessMember(store.randomToken(16), name, role, email);
            if (typeof added == 'string') return again({ error: added });
            log.info('{0} added {1} as {2}, signing in with Cloudflare Access', by, name, role);
            return seeOther(res, `/people?member=${encodeURIComponent(added.id)}&done=added`);
        }
        case 'add-access-email': {
            const email = emailOf(req);
            if (!target || !dashboard().access) break;
            const error = email ? await store.addAccessEmail(target.id, email) : 'Enter the email address the person signs in to Cloudflare Access with.';
            return error ? again({ error }) : back('access-added');
        }
        case 'remove-access': {
            if (!target) break;
            const error = await store.removeAccessEmail(target.id, field(req, 'email').toLowerCase());
            return error ? again({ error }) : back('access-removed');
        }
        case 'role': {
            const role = roleOf(req);
            if (!target || !role) break;
            const error = await store.setRole(target.id, role);
            if (error) return again({ error });
            log.info('{0} made {1} {2}', by, target.name, role);
            return back('role');
        }
        case 'passkey-link': {
            if (!target) break;
            const token = await store.createInvitation(c.member.id, { name: target.name, role: target.role, memberId: target.id });
            log.info('{0} made a passkey link for {1}', by, target.name);
            return again({ link: { name: target.name, url: linkUrl(token), member: true } });
        }
        case 'remove': {
            if (!target) break;
            const error = await store.removeMember(target.id);
            if (error) return again({ error });
            log.info('{0} removed {1}', by, target.name);
            return target.id == c.member.id ? seeOther(res, '/login?signed-out') : back('removed');
        }
    }
    return peoplePage(c, undefined, { error: 'There is no such member, or the form was incomplete.' });
}

// ---- /invite ----

async function invitePage(res: Res, i: store.Invitation, error?: string) {
    const m = i.memberId ? await store.member(i.memberId) : undefined;
    if (i.memberId && !m) return send(res, pp.invalidLinkPage());
    const id = m?.id ?? store.randomToken(16);
    const token = newFlow('join', { h: i.hash, m: id }, Math.min(FLOW_TTL, i.expiresAt - time.now().getTime()));
    const options = await registrationOptions(relyingParty(), passkeyUser({ id, name: i.name }), m?.passkeys ?? [], store.challengeStore('join'));
    send(res, pp.invitePage(i, token, options, dashboard().host, error));
}

// /invite?t=…: the page of an invitation or passkey link. Works without a session.
export async function invite(req: Req, res: Res) {
    if (req.method == 'GET') {
        const t = typeof req.query.t == 'string' && req.query.t.length <= 64 ? req.query.t : '';
        const i = t ? await store.invitation(store.hashToken(t)) : undefined;
        return i ? invitePage(res, i) : send(res, pp.invalidLinkPage());
    }
    const flow = flowOf(field(req, 'join'), 'join');
    const i = flow?.h ? await store.invitation(flow.h) : undefined;
    if (!flow || !i) return send(res, pp.invalidLinkPage());
    const passkey = await verifyRegistration(field(req, 'passkey_registration'), relyingParty(), store.challengeStore('join'));
    if (typeof passkey == 'string') return invitePage(res, i, passkey);
    const m = await store.acceptInvitation(i.hash, flow.m!, passkey);
    if (!m) return send(res, pp.invalidLinkPage());
    log.info(i.memberId ? '{0} added a passkey with a passkey link' : '{0} joined as {1}', m.name, m.role);
    seeOther(res, i.memberId ? '/account?done=added' : '/?joined', sessionCookie(await store.createSession(m.id, 'passkey')));
}

// ---- /account ----

const ACCOUNT_DONE: Record<string, string> = { added: 'The new passkey was added.', removed: 'The passkey was removed.', renamed: 'Your name was changed.' };

// A member without a passkey signs in with Cloudflare Access only, and can't confirm. Their first passkey is made
// only while the request itself carries a valid Access JWT for one of their emails, so that a session cookie alone
// can't add a passkey.
const mayCreateFirstPasskey = async (c: Ctx) => {
    const email = !c.member.passkeys.length && await accessOf(c.req);
    return !!email && c.member.access.some(a => a.email == email);
};

export async function account(c: Ctx) {
    const { req, res, member: m } = c;
    const page = async (o: { message?: string, error?: string } = {}) => send(res, ui.accountPage({
        member: m, method: c.session.method, confirmOptions: await confirmOptions(m), mayCreateFirst: await mayCreateFirstPasskey(c),
        sessions: await store.sessionCount(m.id), ...o,
    }));
    const addPage = async (token: string, error?: string) => send(res, ui.addPasskeyPage(m, token,
        await registrationOptions(relyingParty(), passkeyUser(m), m.passkeys, store.challengeStore('add')), error));

    if (req.method == 'GET') return page({ message: ACCOUNT_DONE[String(req.query.done)] });
    switch (field(req, 'action')) {
        case 'rename': {
            const name = nameOf(req);
            if (!name) return page({ error: 'Enter your name, at most 100 characters.' });
            await store.rename(m.id, name);
            return seeOther(res, '/account?done=renamed');
        }
        case 'end-sessions': {
            const n = await store.endOtherSessions(m.id, c.id);
            return page({ message: n ? `${n} other session(s) ended.` : 'You had no other sessions.' });
        }
        case 'add-passkey':
            return await confirmed(c) ? addPage(newFlow('add', { m: m.id })) : page({ error: NOT_CONFIRMED });
        case 'first-passkey':
            return await mayCreateFirstPasskey(c) ? addPage(newFlow('add', { m: m.id })) : page({ error: 'Sign in through Cloudflare Access to make your first passkey.' });
        case 'register-passkey': {
            const token = field(req, 'add'), flow = flowOf(token, 'add');
            if (flow?.m != m.id) return page({ error: 'Adding the passkey has expired. Try again.' });
            const passkey = await verifyRegistration(field(req, 'passkey_registration'), relyingParty(), store.challengeStore('add'));
            if (typeof passkey == 'string') return addPage(token, passkey);
            if (!store.useNonce(flow.nonce, FLOW_TTL)) return page({ error: 'This passkey was added already.' });
            await store.addPasskey(m.id, passkey);
            return seeOther(res, '/account?done=added');
        }
        case 'remove-passkey':
            if (!await confirmed(c)) return page({ error: NOT_CONFIRMED });
            return await store.removePasskey(m.id, field(req, 'id')) ? seeOther(res, '/account?done=removed') : page({ error: 'This passkey can\'t be removed.' });
    }
    return page({ error: 'Unknown action.' });
}

