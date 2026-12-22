// The People pages of the dashboard (handler/dashboard-people.ts), after Masthead's: the members and their roles, the
// invitation and passkey links, and the page of an invitation.
import { escapeHtml as h } from './content';
import { alert, hidden, page, Page, passkeyCreate, passkeyGetButton, passkeyGetOptions, signInText, status, Viewer, when, errorPage } from './dashboard-pages';
import { INVITATION_TTL, Invitation, Member, Role, ROLE_NAMES, ROLES } from './dashboard-store';

const ROLE_TEXT: Record<Role, string> = {
    admin: 'Admin: everything, including people',
    viewer: 'Viewer: the overview and the configuration',
};

const roleFields = (role: Role = 'viewer') => `<fieldset>
<legend>Role</legend>
${ROLES.map(r => `<p><label><input type="radio" name="role" value="${r}"${r == role ? ' checked' : ''}> ${h(ROLE_TEXT[r])}</label></p>`).join('\n')}
</fieldset>`;

export interface NewLink {
    name: string;
    url: string;
    // a passkey link for a member, not an invitation
    member: boolean;
}

export interface PeopleOptions {
    message?: string;
    error?: string;
    link?: NewLink;
}

const linkCreated = (l: NewLink, now: number) => `<section aria-label="New link" class="panel">
<p role="status">${l.member ? `The passkey link for ${h(l.name)} is ready.` : `The invitation for ${h(l.name)} is ready.`}
Copy it now: the dashboard shows it only once. It works once, until ${when(now + INVITATION_TTL)}.</p>
<p><label>Link <input readonly value="${h(l.url)}"></label></p>
<p>Send it on a channel you trust: whoever opens it first ${l.member ? `can sign in as ${h(l.name)}` : 'becomes the member'}.</p>
</section>`;

// For an admin without a passkey, the forms that need a confirmation are replaced by this.
const needsPasskey = '<p class="note">Changes here are confirmed with your passkey. You have none yet: make one on <a href="/account">your account page</a>.</p>';

export interface PeopleView {
    viewer: Viewer;
    members: Member[];
    invitations: Invitation[];
    // request options for confirming a change with the viewer's passkeys; undefined if they have none
    confirmOptions?: object;
    access: boolean;
    now: number;
}

export function peoplePage(v: PeopleView, o: PeopleOptions = {}): Page {
    const admin = v.viewer.role == 'admin';
    const name = (id: string) => v.members.find(m => m.id == id)?.name ?? 'a former member';
    const confirm = (label: string, fields: Record<string, string>, body = '') =>
        v.confirmOptions ? passkeyGetButton(label, fields, '', body, '/people') : needsPasskey;
    return page('People', `<h1>People</h1>
<p>Admins can invite teammates and change roles. Each change requires passkey confirmation.</p>
${status(o.message)}
${alert(o.error)}
${o.link ? linkCreated(o.link, v.now) : ''}
${admin && v.confirmOptions ? passkeyGetOptions(v.confirmOptions) : ''}
<section>
<h2>Members</h2>
<div class="table-wrap"><table>
<thead><tr><th scope="col">Name</th><th scope="col">Role</th><th scope="col">Signs in with</th><th scope="col">Member since</th>${admin ? '<th scope="col">Actions</th>' : ''}</tr></thead>
<tbody>
${v.members.map(m => `<tr><th scope="row">${h(m.name)}${m.id == v.viewer.id ? ' (you)' : ''}</th><td>${ROLE_NAMES[m.role]}</td><td>${signInText(m)}</td><td>${when(m.createdAt)}</td>
${admin ? `<td><a href="/people?member=${encodeURIComponent(m.id)}">Change</a></td>` : ''}</tr>`).join('\n')}
</tbody>
</table></div>
</section>
${admin ? `<section>
<h2>Invite someone</h2>
<p>The dashboard makes a link that works once, for 7 days. Send it to them yourself: with it, they make a passkey and are a member.</p>
${confirm('Make an invitation link', { action: 'invite' }, `<p><label>Name <input name="name" maxlength="100" required></label></p>\n${roleFields()}\n`)}
</section>
${v.access ? `<section>
<h2>Add someone who signs in with Cloudflare Access</h2>
<p>They sign in with the address Cloudflare Access vouches for, without a link.</p>
${confirm('Add the member', { action: 'add-access' }, `<p><label>Name <input name="name" maxlength="100" required></label></p>
<p><label>Email address in Cloudflare Access <input type="email" name="email" maxlength="254" required></label></p>
${roleFields()}
`)}
</section>` : ''}
${v.invitations.length ? `<section>
<h2>Open links</h2>
<div class="table-wrap"><table>
<thead><tr><th scope="col">For</th><th scope="col">What</th><th scope="col">Made by</th><th scope="col">Valid until</th><th scope="col">Actions</th></tr></thead>
<tbody>
${v.invitations.map(i => `<tr><th scope="row">${h(i.name)}</th><td>${i.memberId ? 'A new passkey' : `Invitation as ${ROLE_NAMES[i.role]}`}</td><td>${h(name(i.createdBy))}</td>
<td>${when(i.expiresAt)}</td><td><form method="post" action="/people" class="inline">${hidden({ action: 'revoke', invitation: i.hash })}<button>Revoke</button></form></td></tr>`).join('\n')}
</tbody>
</table></div>
</section>` : ''}` : '<p>Only admins can invite people or change roles.</p>'}`, { member: v.viewer, current: '/people', status: o.error ? 400 : 200 });
}

export function memberPage(v: PeopleView, m: Member, o: PeopleOptions = {}): Page {
    const self = m.id == v.viewer.id, they = self ? 'you' : h(m.name);
    const confirm = (label: string, fields: Record<string, string>, body = '', cls = '') =>
        v.confirmOptions ? passkeyGetButton(label, { member: m.id, ...fields }, cls, body, '/people') : needsPasskey;
    return page(m.name, `<h1>${h(m.name)}${self ? ' (you)' : ''}</h1>
<p>Member since ${when(m.createdAt)}. Role: ${ROLE_NAMES[m.role]}. Signs in with ${signInText(m)}.</p>
${status(o.message)}
${alert(o.error)}
${o.link ? linkCreated(o.link, v.now) : ''}
${v.confirmOptions ? passkeyGetOptions(v.confirmOptions) : ''}
<section>
<h2>Role</h2>
${confirm('Change the role', { action: 'role' }, roleFields(m.role))}
</section>
<section>
<h2>Lost passkey</h2>
<p>A passkey link lets ${they} add a passkey, for example after losing a phone. It works once, for 7 days. The other passkeys stay.</p>
${confirm('Make a passkey link', { action: 'passkey-link' })}
</section>
${v.access || m.access.length ? `<section>
<h2>Cloudflare Access</h2>
${m.access.length ? `<ul class="plain">
${m.access.map(a => `<li>${h(a.email)}, ${a.lastUsedAt ? `last used ${when(a.lastUsedAt)}` : 'not used yet'} ${confirm('Remove', { action: 'remove-access', email: a.email }, '', 'inline')}</li>`).join('\n')}
</ul>` : `<p>${self ? 'You don\'t' : `${h(m.name)} doesn't`} sign in with Cloudflare Access.</p>`}
${v.access ? confirm('Add the address', { action: 'add-access-email' }, '<p><label>Email address in Cloudflare Access <input type="email" name="email" maxlength="254" required></label></p>\n') : ''}
</section>` : ''}
<section>
<h2>Remove</h2>
<p>${self ? 'You' : h(m.name)} can't sign in any more, and ${self ? 'your' : 'their'} sessions end at once.</p>
${confirm(self ? 'Remove yourself' : `Remove ${m.name}`, { action: 'remove' })}
</section>
<p><a href="/people">Back to People</a></p>`, { member: v.viewer, current: '/people', status: o.error ? 400 : 200 });
}

export const invalidLinkPage = () =>
    errorPage('Link not valid', 'This link doesn\'t work any more: it was used, revoked, or is older than 7 days. Ask an admin for a new one.', 404);

export const invitePage = (i: Invitation, token: string, options: object, host: string, error?: string) =>
    page(i.memberId ? 'Add a passkey' : 'Join the dashboard', `<div class="login">
<h1>${i.memberId ? `A new passkey for ${h(i.name)}` : `Welcome, ${h(i.name)}`}</h1>
${i.memberId ? '<p>Make a passkey on this device to sign in to the dashboard again.</p>'
        : `<p>You are invited to the rssmention dashboard of <strong>${h(host)}</strong>, as ${ROLE_NAMES[i.role]}.</p>
<p>You sign in with a passkey: your device's screen lock, a password manager or a security key. There is no password.</p>`}
${alert(error)}
<form method="post" action="/invite">
${hidden({ join: token })}
${passkeyCreate(options, i.memberId ? 'Create the passkey' : 'Create a passkey and join')}
</form>
</div>`, { status: error ? 400 : 200 });
