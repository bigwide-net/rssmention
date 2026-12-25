// The dashboard's script and styles, served at /dashboard.js and /dashboard.css. The pages work without the script,
// except what needs a passkey, as in Masthead (client/masthead.ts): a button with `data-passkey-create` registers a
// passkey with the options in #passkey-create-options and sends the form with the result in `passkey_registration`;
// one with `data-passkey-get` asks for a passkey with the options in #passkey-get-options and sends the assertion in
// `passkey`.

export const DASHBOARD_JS = `'use strict';
(() => {
  const dec = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0)).buffer;
  const enc = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const jsonOf = id => JSON.parse(document.getElementById(id).textContent);
  const PKC = window.PublicKeyCredential;

  function credentialJSON(cred) {
    if (cred.toJSON) return cred.toJSON();
    const r = cred.response, response = {};
    for (const k of ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle', 'attestationObject'])
      if (r[k]) response[k] = enc(r[k]);
    if (r.getTransports) response.transports = r.getTransports();
    return { id: cred.id, rawId: enc(cred.rawId), type: cred.type, response, clientExtensionResults: cred.getClientExtensionResults(),
      authenticatorAttachment: cred.authenticatorAttachment };
  }
  const requestOptions = o => PKC.parseRequestOptionsFromJSON ? PKC.parseRequestOptionsFromJSON(o)
    : { ...o, challenge: dec(o.challenge), allowCredentials: (o.allowCredentials || []).map(c => ({ ...c, id: dec(c.id) })) };
  const creationOptions = o => PKC.parseCreationOptionsFromJSON ? PKC.parseCreationOptionsFromJSON(o)
    : { ...o, challenge: dec(o.challenge), user: { ...o.user, id: dec(o.user.id) }, excludeCredentials: (o.excludeCredentials || []).map(c => ({ ...c, id: dec(c.id) })) };

  const messages = {
    NotAllowedError: 'It was cancelled or took too long. Try again.',
    AbortError: 'It was cancelled. Try again.',
    InvalidStateError: 'This device already has a passkey for the dashboard.',
    SecurityError: 'This browser does not allow passkeys for this site.',
    NotSupportedError: 'This browser or device does not support passkeys.',
  };
  function showError(form, message) {
    let el = form.querySelector('[data-passkey-error]');
    if (!el) {
      el = document.createElement('p');
      el.setAttribute('role', 'alert');
      el.setAttribute('data-passkey-error', '');
      form.prepend(el);
    }
    el.textContent = message;
  }

  const ceremonies = {
    'data-passkey-create': { field: 'passkey_registration', failed: 'The passkey could not be created.',
      run: () => navigator.credentials.create({ publicKey: creationOptions(jsonOf('passkey-create-options')) }) },
    'data-passkey-get': { field: 'passkey', failed: 'The passkey did not work.',
      run: () => navigator.credentials.get({ publicKey: requestOptions(jsonOf('passkey-get-options')) }) },
  };

  document.addEventListener('click', async e => {
    for (const [attr, c] of Object.entries(ceremonies)) {
      const button = e.target.closest && e.target.closest('[' + attr + ']');
      if (!button || !button.form) continue;
      const form = button.form;
      if (!form.reportValidity()) return;
      button.disabled = true;
      try {
        form.querySelector('input[name="' + c.field + '"]').value = JSON.stringify(credentialJSON(await c.run()));
        form.submit();
      } catch (err) {
        showError(form, c.failed + ' ' + (messages[err && err.name] || 'Try again.'));
        button.disabled = false;
      }
      return;
    }
  });

  // Long lists: the rows marked data-fold are hidden behind a button that shows and hides them again.
  for (const tbody of document.querySelectorAll('tbody:has(> tr[data-fold])')) {
    const rows = tbody.querySelectorAll(':scope > tr[data-fold]'), total = tbody.rows.length;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fold';
    const set = open => {
      for (const r of rows) r.hidden = !open;
      button.setAttribute('aria-expanded', open);
      button.textContent = open ? 'Show fewer' : 'Show all ' + total.toLocaleString('en-US');
    };
    button.addEventListener('click', () => set(button.getAttribute('aria-expanded') != 'true'));
    set(false);
    tbody.closest('.table-wrap').after(button);
  }
})();
`;

const rssBubble = `<g transform='rotate(8 348 97)'>
    <path fill='#dc652e' d='M304 87q0-22 22-22h45q22 0 22 22v23q0 16-14 21v15l-22-14h-31q-22 0-22-22z'/>
    <path fill='#f68039' d='M304 83q0-22 22-22h45q22 0 22 22v23q0 16-14 21v15l-22-14h-31q-22 0-22-22z'/>
    <circle cx='335' cy='109' r='4' fill='white'/>
    <path fill='none' stroke='white' stroke-width='5.5' stroke-linecap='round' d='M334 92a18 18 0 0 1 18 18M334 79a31 31 0 0 1 31 31'/>
  </g>`;

export const DASHBOARD_FAVICON = 'data:image/svg+xml,' + encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="299 53 100 100">${rssBubble}</svg>`
);

export const DASHBOARD_CSS = `:root {
  color-scheme: light dark;
  --conversation: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 530 170'>\\
  <defs>\\
    <linearGradient id='sky' x2='0' y2='1'><stop stop-color='%23ffecd9'/><stop offset='.6' stop-color='%23ffdbb0'/><stop offset='1' stop-color='%23ffedc8'/></linearGradient>\\
    <linearGradient id='fade'><stop stop-color='%23ffecd9'/><stop offset='.34' stop-color='%23ffecd9' stop-opacity='0'/></linearGradient>\\
  </defs>\\
  <path fill='url(%23sky)' d='M0 0h530v170H0z'/>\\
  <circle cx='437' cy='82' r='44' fill='%23ffb04e'/>\\
  <path fill='%23fff9ee' d='M65 70q6-10 22-9 13-27 33-4 24-3 28 13zM423 49q6-10 18-9 14-21 31-4 24-2 26 13zM172 36q5-7 12-6 10-17 24-2 14-2 16 8z'/>\\
  <path fill='%23ffc689' d='M0 137q80-37 135-40t133 25 139-22 123-27v97H0z'/>\\
  <path fill='%23f3a372' d='M0 130q76-15 177-12t148 15q95-35 142-32t63-12v81H0z'/>\\
  <path fill='%23dd805c' d='M42 170q115-68 246-32t242-19v51z'/>\\
  <path fill='%23ad5945' d='M225 170q76-28 160-19t145-22v41z'/>\\
  <path fill='url(%23fade)' d='M0 0h530v170H0z'/>\\
  <g transform='rotate(-8 285 70)'>\\
    <path fill='%23d87944' opacity='.28' d='M225 54q0-24 24-24h52q24 0 24 24v30q0 23-24 23h-35l-23 16v-17q-18-4-18-22z'/>\\
    <path fill='%23fffaf5' d='M225 49q0-24 24-24h52q24 0 24 24v30q0 23-24 23h-35l-23 16v-17q-18-4-18-22z'/>\\
    <g fill='%23e67638'><circle cx='252' cy='64' r='6'/><circle cx='274' cy='64' r='6'/><circle cx='296' cy='64' r='6'/></g>\\
  </g>\\
  ${encodeURIComponent(rssBubble)}\\
  <path fill='none' stroke='%23df7838' stroke-linecap='round' stroke-width='3.5' d='m202 63-11-3m18-9-7-8m3 32-10 4m158-39 4-10m7 16 10-7'/>\\
</svg>");
  --tint: light-dark(#fff2e5, #402d24);
  --canvas: light-dark(#fff9f3, #211b19);
  --surface: light-dark(white, #302723);
  --ink: light-dark(#342823, #ffefe5);
  --muted: light-dark(#716158, #d7bfb1);
  --line: light-dark(#ebdfd4, #52423a);
  --accent: light-dark(#a54110, #ffb37c);
  --active: light-dark(#ffe8d3, #553220);
  --danger: light-dark(#a3242a, #ff9b95);
  font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: var(--ink);
  background: var(--canvas);
  accent-color: var(--accent);
}
body { margin: 0; overflow-wrap: anywhere; }
body > header {
  display: flex; flex-wrap: wrap; align-items: center; gap: .5rem 1.5rem;
  background: var(--surface); padding: .9rem max(4%, (100% - 72rem) / 2); border-bottom: 1px solid var(--line);
}
.brand { font-size: 1.3rem; letter-spacing: -.04em; font-weight: 750; color: inherit; text-decoration: none; }
header nav { display: flex; flex-wrap: wrap; align-items: center; gap: .25rem; flex: 1; }
header nav a, header form a { display: inline-flex; gap: .45rem; align-items: center; vertical-align: middle; }
header svg { flex: none; width: 1.1rem; height: 1.1rem; }
header nav a { padding: .4rem .75rem; border-radius: .6rem; color: inherit; text-decoration: none; font-weight: 500; }
header nav a:hover { background: var(--canvas); }
header nav a[aria-current] { background: var(--active); color: var(--accent); font-weight: 650; }
header form { margin-left: auto; }
header form button { background: transparent; color: var(--muted); border: 0; padding: .4rem; font-size: .9rem; }
header form button:hover { text-decoration: underline; }
header form a { color: var(--muted); font-size: .9rem; text-decoration: none; padding: .4rem; border-radius: .5rem; }
header form a:hover { text-decoration: underline; }
header form a[aria-current] { color: var(--accent); font-weight: 650; }
section.panel { margin-block: 1rem; }
main { width: min(72rem, 92%); margin: 0 auto; padding-block: 2rem 4rem; }
h1, h2, h3 { line-height: 1.2; letter-spacing: -.03em; }
h1 { margin: 0 0 1.2rem; font-size: 2rem; }
h2 { font-size: 1.35rem; margin-top: 2.2rem; }
h3 { font-size: 1.1rem; }
a { color: var(--accent); text-underline-offset: .15em; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
.muted, caption, .note { color: var(--muted); }
.note { font-size: .9rem; }
.table-wrap { overflow-x: auto; }
thead { background: var(--tint); }
table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; }
caption { text-align: left; padding: .7rem 1rem 0; font-size: .9rem; }
th, td { text-align: left; padding: .55rem 1rem; border-bottom: 1px solid var(--line); vertical-align: top; }
tbody tr:last-child > * { border-bottom: 0; }
thead th { font-size: .82rem; font-weight: 600; color: var(--muted); }
thead tr:first-child th[colspan] { text-align: center; border-bottom: 0; padding-bottom: 0; }
td.num, th.num { text-align: right; }
td.num.zero { color: var(--muted); }
.kind { display: inline-block; font-size: .75rem; font-weight: 600; color: var(--accent); background: var(--active); border-radius: 99rem; padding: 0 .5rem; margin-left: .4rem; }
dl.config { display: grid; grid-template-columns: minmax(10rem, max-content) minmax(0, 1fr); gap: .35rem 1.2rem; margin: 0; }
dl.config dt { font-weight: 600; }
dl.config dd { margin: 0; }
dl.config dl.config { border-left: 2px solid var(--line); padding-left: .9rem; }
.panel { padding: 1rem 1.2rem; }
ul.plain { margin: 0; padding-left: 1.1rem; }
pre { white-space: pre-wrap; background: var(--canvas); border: 1px solid var(--line); border-radius: .5rem; padding: .6rem .8rem; font-size: .85rem; max-height: 20rem; overflow: auto; }
code { font-size: .9em; }
.secret { color: var(--muted); font-style: italic; }
[role=alert], [role=status] { border-radius: .75rem; padding: .8rem 1rem; background: var(--tint); }
[role=alert] { background: light-dark(#ffe8e5, #4b2624); color: var(--danger); font-weight: 600; }
[role=status] { color: var(--accent); font-weight: 600; }
label { display: block; font-weight: 600; }
input:not([type=hidden], [type=radio], [type=checkbox]) { display: block; margin-top: .3rem; font: inherit; padding: .5rem .6rem; border: 1px solid var(--line); border-radius: .5rem; width: min(26rem, 100%); box-sizing: border-box; background: var(--surface); color: inherit; }
button { font: inherit; max-width: 100%; overflow-wrap: anywhere; font-weight: 600; padding: .5rem 1rem; border-radius: .5rem; border: 1px solid var(--accent); background: var(--accent); color: var(--surface); cursor: pointer; }
button:enabled:hover { filter: brightness(.92); }
button:disabled { opacity: .6; cursor: default; }
fieldset { min-width: 0; border: 1px solid var(--line); border-radius: .6rem; padding: .2rem 1rem .4rem; margin: 1rem 0; max-width: 32rem; }
legend { font-weight: 600; padding: 0 .3rem; }
fieldset p { margin: .5rem 0; }
fieldset label { display: flex; align-items: center; gap: .5rem; font-weight: 400; }
input:is([type=radio], [type=checkbox]) { margin: 0; flex: none; width: 1rem; height: 1rem; }
form.inline { display: inline; }
form.inline button { padding: .2rem .7rem; font-size: .9rem; background: transparent; color: var(--accent); }
button.fold { margin-top: .6rem; padding: .3rem .8rem; font-size: .9rem; background: transparent; color: var(--accent); }
.fetch-error { font-size: .85rem; font-weight: 500; margin: .4rem 0 0; max-width: 32rem; }
/* Dashboard illustration and totals */
.welcome, .login::before {
  background: #ffecd9 var(--conversation) right center / auto 100% no-repeat;
}
.welcome { padding: 1.65rem 2rem; border-radius: 1.15rem; color: #482d20; }
.welcome > * { max-width: 56%; }
.welcome h1 { margin-bottom: .45rem; }
.welcome p { margin: 0 0 .45rem; font-weight: 550; }
.welcome small { color: #854620; font-weight: 550; font-size: .9rem; }
.metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 1rem; margin: 1.25rem 0 2rem; }
.metrics > div, .login, .panel, .table-wrap {
  background: var(--surface); border: 1px solid var(--line); border-radius: 1rem;
  box-shadow: 0 2px 6px #71462606;
}
.metrics > div { padding: 1.1rem 1.25rem; }
.metrics dt { display: flex; align-items: center; gap: .55rem; font-size: .91rem; font-weight: 600; }
.metrics svg { flex: none; width: 1.35rem; height: 1.35rem; color: light-dark(#cc581b, #ffae72); }
.metrics > div:nth-child(2) svg { color: light-dark(#ad533e, #ffa98f); }
.metrics > div:nth-child(3) svg { color: light-dark(#28766c, #84d8c6); }
.metrics > div:last-child svg { color: light-dark(#936020, #f8c56d); }
.metrics dd { display: flex; align-items: baseline; flex-wrap: wrap; column-gap: .7rem; margin: .55rem 0 0;
  font-size: 1.85rem; font-weight: 700; line-height: 1.25; font-variant-numeric: tabular-nums; }
.metrics small { color: var(--muted); font-size: .82rem; font-weight: 450; }
.activity table { table-layout: fixed; }
.activity thead th { vertical-align: middle; text-align: center; }
.activity thead th:first-child[rowspan] { width: 29%; text-align: left; }
.activity thead th:last-child[rowspan] { width: 10%; }
.activity :is(td, th) { padding: .8rem .5rem; vertical-align: middle; }
.activity tr > th:first-child:not(.num) { padding-left: 1.25rem; }
.activity .num { text-align: center; }
.activity thead tr + tr th { font-size: .78rem; padding: .35rem; }
.activity tbody th { font-weight: 600; }
.activity tbody a { color: var(--ink); text-decoration: none; }
.activity tbody a:hover { color: var(--accent); text-decoration: underline; }
.activity .note { font-weight: 400; font-size: .82rem; }
.activity tr > :where(td:nth-child(even), th[colspan], th.num[rowspan]), .activity thead tr + tr th:nth-child(odd) {
  border-left: 1px solid var(--line);
}
.activity tfoot { border-top: 1px solid var(--line); background: var(--tint); font-weight: 650; }
.activity tfoot > tr > * { border-bottom: none; }
.activity tbody tr:hover { background: var(--canvas); }
.guide { margin-top: 1.1rem; color: var(--muted); max-width: 48rem; font-size: .92rem; }
summary { color: var(--accent); cursor: pointer; font-weight: 550; }
.kind.feed { color: light-dark(#226657, #9adccb); background: light-dark(#e2f5ee, #1d453e); }
.kind.proxy { color: light-dark(#744990, #dfbcff); background: light-dark(#f4eaff, #4a3353); }
.periods { display: none; }

/* People, account and sign-in */
main > h1 + p:not([role]) { color: var(--muted); max-width: 50rem; }
main > section:has(> form):not(.panel) {
  padding: 1.4rem; margin: 1.25rem 0; border-radius: 1rem; background: var(--surface); border: 1px solid var(--line);
}
main > section:has(> form) h2 { margin-top: 0; }
body > header:not(:has(nav)) { justify-content: center; border: 0; padding-top: 2rem; background: transparent; }
.login { padding: 0 1.75rem 1.65rem; margin: .5rem auto; width: min(29rem, 100%); box-sizing: border-box; }
.login::before { content: ''; display: block; height: 7.7rem; margin: 0 -1.75rem 1.5rem; border-radius: 1rem 1rem 0 0; }
.login h1 { font-size: 1.65rem; margin-bottom: .65rem; }
.login p { margin-block: 1rem; }
.login button { width: 100%; }
.login form:last-child p:last-child { margin-bottom: 0; }
@media (max-width: 70rem) {
  .metrics { gap: .75rem; }
  .metrics > div { padding: .95rem; }
  .metrics dt { font-size: .86rem; }
  .welcome { background-size: 50% auto; background-position: right bottom; }
  .activity thead th:first-child[rowspan] { width: 26%; }
  .activity thead th:last-child[rowspan] { width: 13%; }
}
@media (max-width: 60rem) {
  .metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  header nav { flex-basis: 100%; order: 1; }
  .brand { margin-right: auto; }
  header form { max-width: 55%; }
  dl.config { grid-template-columns: minmax(0, 1fr); gap: .2rem; }
  dl.config dd + dt { margin-top: .75rem; }
  .welcome { padding: 1.2rem 1.4rem; }
}
@media (max-width: 52rem) {
  /* Each row becomes a compact comparison of the same two time windows. */
  .activity.table-wrap { background: none; border: 0; border-radius: 0; box-shadow: none; }
  .activity :is(table, tbody, tfoot) { display: block; }
  .activity thead { position: absolute; clip-path: inset(50%); width: 1px; height: 1px; overflow: hidden; }
  .activity :is(tbody, tfoot) tr { display: grid; grid-template-columns: minmax(0, 1fr) 24%;
    margin-bottom: .85rem; padding: 1rem; background: var(--surface); border: 1px solid var(--line); border-radius: 1rem; }
  .activity tfoot { background: none; border: 0; }
  .activity tr > th:first-child:not(.num) { grid-column: 1 / -1; padding: 0; border: 0; }
  .activity tr > td.num { border: 0; padding: .3rem 0; text-align: right; font-size: .9rem; }
  .activity tr > td.num:nth-child(even), .periods { display: grid; grid-template-columns: minmax(0, 1fr) 31.58%; }
  .activity tr > td.num::before { text-align: left; color: var(--muted); }
  .activity tr > td:nth-child(2)::before { content: 'Posts feed requests'; }
  .activity tr > td:nth-child(4)::before { content: 'Comment feed requests'; }
  .activity tr > td:nth-child(6)::before { content: 'Comments published'; }
  .activity tr > td.num:last-child { grid-column: 1 / -1; grid-template-columns: minmax(0, 1fr) 24%; border-top: 1px solid var(--line); padding: .65rem 0 0; margin-top: .4rem; }
  .activity tr > td:last-child::before { content: 'WebSub subscriptions'; }
  .periods { grid-template-columns: 1fr 24%; margin: .75rem 0 .25rem; font-size: .8rem; color: var(--muted); text-align: right; }
}
@media (max-width: 40rem) {
  body > header { gap: .65rem; }
  header nav { justify-content: space-between; }
  header nav a { padding: .5rem; font-size: .9rem; }
  header form { display: flex; align-items: center; flex-wrap: wrap; justify-content: flex-end; }
  main { padding-top: 1.2rem; }
  h1 { font-size: 1.65rem; }
  h2 { margin-top: 1.6rem; }
  .welcome { padding: 1.1rem 1.2rem 6rem; background-size: auto 6.5rem; }
  .welcome > * { max-width: none; }
  .metrics { margin: .9rem 0 1.5rem; gap: .65rem; }
  .metrics > div { padding: .85rem; display: flex; flex-direction: column; justify-content: space-between; }
  .metrics dt { align-items: start; gap: .4rem; line-height: 1.35; }
  .metrics svg { width: 1.15rem; height: 1.15rem; }
  .metrics dd { font-size: 1.5rem; gap: .15rem .5rem; }
  .metrics small { font-size: .75rem; }
  .table-wrap:not(.activity) table { min-width: 34rem; }
  .login::before { background-size: auto 100%; height: 6rem; }
}
@media (max-width: 26rem) {
  header form svg { display: none; }
  header nav a { padding: .45rem .35rem; }
  .metrics small { flex-basis: 100%; }
}
@media (max-width: 22rem) {
  .metrics dt { flex-direction: column; }
}

`;
