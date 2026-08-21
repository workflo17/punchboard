// Server-rendered HTML. No client framework and no build step, because the new
// ground being broken in this project is the database underneath, not the
// rendering on top. Every mutation is a plain form post, so the whole app works
// with JavaScript switched off and on a phone with one bar of signal in a
// basement, which is where punch lists actually get written.

import type { Job, Item, Phase } from './store.ts';
import { PHASES, PHASE_LABEL } from './store.ts';
import type { Principal } from './auth.ts';
import { can, type Action } from './rbac.ts';

export const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const STYLE = `
:root{
  --paper:#EDE9E1; --card:#FBFAF7; --line:#C9C2B4; --ink:#23262B; --soft:#6A6E76;
  --blue:#1F4E79; --orange:#D2601A; --green:#2E6B4F; --shadow:0 1px 0 rgba(35,38,43,.06),0 6px 18px -12px rgba(35,38,43,.4);
}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){
  --paper:#15171B; --card:#1D2025; --line:#343941; --ink:#E9E7E2; --soft:#9BA1AB;
  --blue:#79A9D8; --orange:#F0873F; --green:#5FBF8F; --shadow:0 1px 0 rgba(0,0,0,.4),0 6px 18px -12px #000;
}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);
  font:16px/1.55 ui-sans-serif,system-ui,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--blue)} a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
.wrap{max-width:960px;margin:0 auto;padding:20px 18px 72px}
.title{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px 16px;border:1px solid var(--line);
  background:var(--card);padding:12px 16px;box-shadow:var(--shadow)}
.title h1{margin:0;font-size:19px;letter-spacing:.08em;text-transform:uppercase}
.title .who{margin-left:auto;font-size:13px;color:var(--soft)}
nav{display:flex;gap:2px;margin:14px 0 18px;flex-wrap:wrap}
nav a{padding:7px 14px;border:1px solid var(--line);background:var(--card);text-decoration:none;color:var(--ink);font-size:14px}
nav a[aria-current=page]{background:var(--blue);color:#fff;border-color:var(--blue)}
h2{font-size:15px;letter-spacing:.09em;text-transform:uppercase;color:var(--soft);margin:26px 0 10px}
.job{border:1px solid var(--line);border-left:4px solid var(--blue);background:var(--card);
  padding:12px 15px;margin-bottom:8px;box-shadow:var(--shadow)}
.job[data-phase=punchout]{border-left-color:var(--orange)}
.job[data-phase=hold]{border-left-color:var(--soft)}
.job[data-phase=done]{border-left-color:var(--green)}
.job .row{display:flex;flex-wrap:wrap;align-items:baseline;gap:8px 12px}
.job .num{font-family:ui-monospace,Consolas,monospace;font-size:13px;color:var(--soft)}
.job .name{font-weight:600;font-size:17px}
.job .meta,.job .prog{font-size:13px;color:var(--soft)}
.job .prog{margin-left:auto;font-variant-numeric:tabular-nums}
.chip{font-size:11px;letter-spacing:.08em;text-transform:uppercase;border:1px solid var(--line);padding:2px 7px;color:var(--soft)}
.item{display:flex;align-items:baseline;gap:10px;padding:8px 0;border-top:1px solid var(--line)}
.item.done .body{text-decoration:line-through;color:var(--soft)}
.item .body{flex:1;min-width:0}
.item .due{font-size:13px;color:var(--soft);font-variant-numeric:tabular-nums}
.item .due.late{color:var(--orange);font-weight:600}
.item .flag{font-size:12px;color:var(--orange)}
form.inline{display:inline}
button{font:inherit;cursor:pointer;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:5px 11px}
button.primary{background:var(--blue);border-color:var(--blue);color:#fff}
button.link{border:0;background:none;color:var(--soft);text-decoration:underline;padding:2px 4px;font-size:13px}
input,select{font:inherit;padding:8px 10px;border:1px solid var(--line);background:var(--card);color:var(--ink);max-width:100%}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:8px}
.panel{border:1px solid var(--line);background:var(--card);padding:16px;box-shadow:var(--shadow);margin-bottom:16px}
.panel h3{margin:0 0 12px;font-size:14px;letter-spacing:.08em;text-transform:uppercase;color:var(--soft)}
.err{border-left:4px solid var(--orange);background:var(--card);padding:10px 14px;margin-bottom:14px}
.ok{border-left:4px solid var(--green);background:var(--card);padding:10px 14px;margin-bottom:14px;word-break:break-all}
.auth{max-width:420px;margin:8vh auto}
.auth label{display:block;margin-bottom:10px;font-size:14px;color:var(--soft)}
.auth input{width:100%;margin-top:4px}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line)}
th{font-size:12px;letter-spacing:.07em;text-transform:uppercase;color:var(--soft)}
.muted{color:var(--soft);font-size:14px}
@media print{nav,button,form,.title .who{display:none}body{background:#fff}}
`;

export function layout(opts: {
  title: string;
  who?: Principal | null;
  org?: string;
  tab?: string;
  body: string;
}): string {
  const nav = opts.who && opts.who.role !== 'client'
    ? `<nav>
        ${['board', 'today', 'closed', 'team'].map((t) =>
          `<a href="/${t === 'board' ? '' : t}"${opts.tab === t ? ' aria-current="page"' : ''}>${t[0]!.toUpperCase() + t.slice(1)}</a>`,
        ).join('')}
       </nav>`
    : '';

  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(opts.title)}</title><style>${STYLE}</style>
</head><body><div class="wrap">
<div class="title">
  <h1>${esc(opts.org ?? 'Punchboard')}</h1>
  <span class="chip">Punchboard</span>
  ${opts.who ? `<span class="who">${esc(opts.who.name)} &middot; ${esc(opts.who.role)}${
    opts.who.role === 'client' ? '' : ` &middot; <form class="inline" method="post" action="/logout"><button class="link">Sign out</button></form>`
  }</span>` : ''}
</div>
${nav}
${opts.body}
</div></body></html>`;
}

const dateStr = (d: string | null): string => (d ? String(d).slice(0, 10) : '');

function itemRow(it: Item, who: Principal, today: string): string {
  const late = !it.done && it.due && dateStr(it.due) < today;
  const editable = can(who.role, 'item:update');
  return `<div class="item${it.done ? ' done' : ''}">
    ${editable
      ? `<form class="inline" method="post" action="/items/${it.id}/toggle">
           <button aria-label="${it.done ? 'Reopen' : 'Complete'}">${it.done ? '&#10003;' : '&nbsp;&nbsp;'}</button>
         </form>`
      : `<span aria-hidden="true">${it.done ? '&#10003;' : '&middot;'}</span>`}
    <span class="body">${esc(it.body)}
      ${it.assignee ? `<span class="muted"> &middot; ${esc(it.assignee)}</span>` : ''}
      ${it.blocked_on ? `<span class="flag"> &middot; waiting on ${esc(it.blocked_on)}</span>` : ''}
    </span>
    <span class="due${late ? ' late' : ''}">${dateStr(it.due)}</span>
    ${can(who.role, 'item:delete')
      ? `<form class="inline" method="post" action="/items/${it.id}/delete"><button class="link">remove</button></form>`
      : ''}
  </div>`;
}

export function boardPage(o: {
  jobs: Job[]; who: Principal; org: string; today: string; error?: string;
}): string {
  const cards = o.jobs.map((j) => `
    <article class="job" data-phase="${esc(j.phase)}">
      <div class="row">
        <span class="num">${esc(j.num)}</span>
        <a class="name" href="/jobs/${j.id}">${esc(j.name)}</a>
        <span class="chip">${esc(PHASE_LABEL[j.phase])}</span>
        <span class="prog">${j.done_count}/${j.done_count + j.open_count} done${
          j.target ? ` &middot; target ${dateStr(j.target)}` : ''
        }${j.blocked_count ? ` &middot; ${j.blocked_count} waiting` : ''}</span>
      </div>
      <div class="row"><span class="meta">${esc(j.client)}${j.address ? ` &middot; ${esc(j.address)}` : ''}${
        j.crew ? ` &middot; crew ${esc(j.crew)}` : ''
      }</span></div>
    </article>`).join('');

  const newJob = can(o.who.role, 'job:create')
    ? `<div class="panel"><h3>Add a job</h3>
        <form method="post" action="/jobs"><div class="grid">
          <input name="num" placeholder="Job number" aria-label="Job number">
          <input name="name" placeholder="Job name" aria-label="Job name" required>
          <input name="client" placeholder="Client" aria-label="Client">
          <input name="address" placeholder="Address" aria-label="Address">
          <input name="crew" placeholder="Crew" aria-label="Crew">
          <input name="target" type="date" aria-label="Target date">
        </div><p><button class="primary" type="submit">Add job</button></p></form>
       </div>`
    : '';

  return layout({
    title: `${o.org} board`, who: o.who, org: o.org, tab: 'board',
    body: `${o.error ? `<p class="err">${esc(o.error)}</p>` : ''}
      <h2>Open jobs</h2>
      ${cards || '<p class="muted">Nothing on the board yet.</p>'}
      ${newJob}`,
  });
}

export function jobPage(o: {
  job: Job; items: Item[]; who: Principal; org: string; today: string; shareUrl?: string;
}): string {
  const open = o.items.filter((i) => !i.done);
  const done = o.items.filter((i) => i.done);

  const phaseForm = can(o.who.role, 'job:phase')
    ? `<form class="inline" method="post" action="/jobs/${o.job.id}/phase">
         <select name="phase" aria-label="Phase">${PHASES.map((p) =>
           `<option value="${p}"${p === o.job.phase ? ' selected' : ''}>${PHASE_LABEL[p]}</option>`).join('')}</select>
         <button type="submit">Set phase</button>
       </form>`
    : `<span class="chip">${esc(PHASE_LABEL[o.job.phase])}</span>`;

  const addForm = can(o.who.role, 'item:create')
    ? `<form method="post" action="/jobs/${o.job.id}/items"><div class="grid">
         <input name="body" placeholder="What needs doing" aria-label="Punch item" required>
         <input name="assignee" placeholder="Who" aria-label="Assignee">
         <input name="due" type="date" aria-label="Due">
       </div><p><button class="primary" type="submit">Add item</button></p></form>`
    : '';

  const shareBox = can(o.who.role, 'share:create')
    ? `<div class="panel"><h3>Client link</h3>
        ${o.shareUrl ? `<p class="ok">${esc(o.shareUrl)}</p>` : ''}
        <p class="muted">A read-only view of this job. No account, revocable, expires when you say.</p>
        <form method="post" action="/jobs/${o.job.id}/share">
          <input name="label" placeholder="Who is it for" aria-label="Label">
          <input name="days" type="number" min="1" max="365" placeholder="Days" aria-label="Days valid" style="width:110px">
          <button type="submit">Create link</button>
        </form></div>`
    : '';

  return layout({
    title: `${o.job.num} ${o.job.name}`, who: o.who, org: o.org, tab: 'board',
    body: `<p class="muted"><a href="/">&larr; Board</a></p>
      <div class="panel">
        <div class="row"><strong style="font-size:19px">${esc(o.job.num)} ${esc(o.job.name)}</strong></div>
        <p class="muted">${esc(o.job.client)}${o.job.address ? ` &middot; ${esc(o.job.address)}` : ''}${
          o.job.crew ? ` &middot; crew ${esc(o.job.crew)}` : ''
        }${o.job.target ? ` &middot; target ${dateStr(o.job.target)}` : ''}</p>
        <p>${phaseForm}
        ${can(o.who.role, 'job:delete')
          ? ` <form class="inline" method="post" action="/jobs/${o.job.id}/delete"><button class="link">delete job</button></form>`
          : ''}</p>
      </div>
      <h2>Open (${open.length})</h2>
      <div class="panel">${open.map((i) => itemRow(i, o.who, o.today)).join('') || '<p class="muted">Nothing open.</p>'}</div>
      ${addForm}
      ${done.length ? `<h2>Done (${done.length})</h2><div class="panel">${done.map((i) => itemRow(i, o.who, o.today)).join('')}</div>` : ''}
      ${shareBox}`,
  });
}

export function todayPage(o: {
  sheet: { overdue: (Item & { job: string })[]; today: (Item & { job: string })[]; week: (Item & { job: string })[]; blocked: (Item & { job: string })[] };
  who: Principal; org: string; today: string;
}): string {
  const block = (title: string, rows: (Item & { job: string })[]) =>
    rows.length
      ? `<h2>${title} (${rows.length})</h2><div class="panel"><table><tbody>${rows.map((r) => `
          <tr><td>${esc(r.body)}</td><td class="muted">${esc(r.job)}</td>
          <td class="muted">${esc(r.assignee)}</td>
          <td class="muted">${r.blocked_on ? `waiting on ${esc(r.blocked_on)}` : dateStr(r.due)}</td></tr>`).join('')}</tbody></table></div>`
      : '';

  const empty = !o.sheet.overdue.length && !o.sheet.today.length && !o.sheet.week.length && !o.sheet.blocked.length;

  return layout({
    title: `${o.org} day sheet`, who: o.who, org: o.org, tab: 'today',
    body: `<p class="muted">${o.today} &middot; the sheet that rides in the truck. <button onclick="print()">Print</button></p>
      ${block('Overdue', o.sheet.overdue)}
      ${block('Due today', o.sheet.today)}
      ${block('This week', o.sheet.week)}
      ${block('Waiting on somebody', o.sheet.blocked)}
      ${empty ? '<p class="muted">Nothing is due and nothing is blocked.</p>' : ''}`,
  });
}

export function teamPage(o: {
  members: { id: number; name: string; email: string; role: string; disabled_at: string | null }[];
  links: { id: number; job_id: number | null; label: string; expires_at: string | null }[];
  who: Principal; org: string; error?: string; created?: string;
}): string {
  const invite = can(o.who.role, 'member:invite')
    ? `<div class="panel"><h3>Add somebody</h3>
        <form method="post" action="/members"><div class="grid">
          <input name="name" placeholder="Name" aria-label="Name" required>
          <input name="email" type="email" placeholder="Email" aria-label="Email" required>
          <input name="password" type="password" placeholder="Temporary password" aria-label="Temporary password" required minlength="10">
          <select name="role" aria-label="Role"><option value="crew">Crew</option><option value="owner">Owner</option></select>
        </div><p><button class="primary" type="submit">Add</button></p></form></div>`
    : '';

  return layout({
    title: `${o.org} team`, who: o.who, org: o.org, tab: 'team',
    body: `${o.error ? `<p class="err">${esc(o.error)}</p>` : ''}
      ${o.created ? `<p class="ok">${esc(o.created)}</p>` : ''}
      <h2>People</h2>
      <div class="panel"><table>
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr></thead>
        <tbody>${o.members.map((m) => `<tr><td>${esc(m.name)}</td><td>${esc(m.email)}</td><td>${esc(m.role)}</td>
          <td>${m.disabled_at ? '<span class="muted">disabled</span>' : ''}</td></tr>`).join('')}</tbody>
      </table></div>
      ${invite}
      <h2>Client links</h2>
      <div class="panel">${o.links.length
        ? `<table><thead><tr><th>Label</th><th>Scope</th><th>Expires</th><th></th></tr></thead><tbody>${
            o.links.map((l) => `<tr><td>${esc(l.label || 'unnamed')}</td>
              <td>${l.job_id ? `job ${l.job_id}` : 'whole board'}</td>
              <td>${dateStr(l.expires_at) || 'never'}</td>
              <td>${can(o.who.role, 'share:revoke')
                ? `<form class="inline" method="post" action="/shares/${l.id}/revoke"><button class="link">revoke</button></form>`
                : ''}</td></tr>`).join('')}</tbody></table>`
        : '<p class="muted">No live client links.</p>'}</div>`,
  });
}

export function closedPage(o: { jobs: Job[]; who: Principal; org: string }): string {
  return layout({
    title: `${o.org} closed jobs`, who: o.who, org: o.org, tab: 'closed',
    body: `<h2>Closed</h2>${o.jobs.length
      ? o.jobs.map((j) => `<article class="job" data-phase="done"><div class="row">
          <span class="num">${esc(j.num)}</span><a class="name" href="/jobs/${j.id}">${esc(j.name)}</a>
          <span class="prog">${j.done_count}/${j.done_count + j.open_count} done</span></div></article>`).join('')
      : '<p class="muted">Nothing closed yet.</p>'}`,
  });
}

export function clientPage(o: { jobs: Job[]; items: Map<number, Item[]>; who: Principal; org: string; today: string }): string {
  const body = o.jobs.map((j) => {
    const its = o.items.get(j.id) ?? [];
    const open = its.filter((i) => !i.done);
    return `<article class="job" data-phase="${esc(j.phase)}">
      <div class="row"><span class="num">${esc(j.num)}</span><span class="name">${esc(j.name)}</span>
        <span class="chip">${esc(PHASE_LABEL[j.phase])}</span>
        <span class="prog">${its.length - open.length}/${its.length} done</span></div>
      <div>${its.map((i) => itemRow(i, o.who, o.today)).join('') || '<p class="muted">No punch list yet.</p>'}</div>
    </article>`;
  }).join('');

  return layout({
    title: `${o.org} progress`, who: o.who, org: o.org,
    body: `<p class="muted">A read-only view shared with you by ${esc(o.org)}. It updates as the work does.</p>
      ${body || '<p class="muted">Nothing to show.</p>'}`,
  });
}

export function authPage(o: { mode: 'login' | 'signup' | 'forgot' | 'reset'; error?: string; notice?: string; token?: string }): string {
  const f = {
    login: { h: 'Sign in', action: '/login', btn: 'Sign in' },
    signup: { h: 'Start a board', action: '/signup', btn: 'Create the company' },
    forgot: { h: 'Reset your password', action: '/forgot', btn: 'Send a reset link' },
    reset: { h: 'Choose a new password', action: '/reset', btn: 'Set password' },
  }[o.mode];

  const fields =
    o.mode === 'signup'
      ? `<label>Company<input name="company" required></label>
         <label>Your name<input name="name" required></label>
         <label>Email<input name="email" type="email" required></label>
         <label>Password<input name="password" type="password" required minlength="10"></label>`
      : o.mode === 'login'
      ? `<label>Email<input name="email" type="email" required></label>
         <label>Password<input name="password" type="password" required></label>`
      : o.mode === 'forgot'
      ? `<label>Email<input name="email" type="email" required></label>`
      : `<input type="hidden" name="token" value="${esc(o.token)}">
         <label>New password<input name="password" type="password" required minlength="10"></label>`;

  const alt = {
    login: '<p class="muted"><a href="/signup">Start a new board</a> &middot; <a href="/forgot">Forgot your password</a></p>',
    signup: '<p class="muted">Already have one? <a href="/login">Sign in</a></p>',
    forgot: '<p class="muted"><a href="/login">Back to signing in</a></p>',
    reset: '',
  }[o.mode];

  return layout({
    title: f.h,
    body: `<div class="auth"><div class="panel"><h3>${f.h}</h3>
      ${o.error ? `<p class="err">${esc(o.error)}</p>` : ''}
      ${o.notice ? `<p class="ok">${esc(o.notice)}</p>` : ''}
      <form method="post" action="${f.action}">${fields}
        <p><button class="primary" type="submit">${f.btn}</button></p></form>
      ${alt}</div></div>`,
  });
}

export type { Phase };
