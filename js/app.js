import { CONFIG } from './config.js';
import { PORTAL, SELF, MY_ROLE, portalUrl, goToPortal } from './portal.js';
import * as S from './store.js';
import * as sync from './sync.js';
import { getLabel, getReportedReactions, getRecalls, drugLinks, checkInteractions, trimText } from './drugdata.js';
import { ask, md, speakable, emergencyNotice, readingLinks } from './chat.js';

/* ---------------- helpers ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s = '') => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = (iso, opts = { weekday: 'short', month: 'short', day: 'numeric' }) => (iso ? new Date(iso + 'T12:00:00').toLocaleDateString(undefined, opts) : '');
const fmtTime = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); };
const relDays = (n) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : n === -1 ? 'yesterday' : n > 0 ? `in ${n} days` : `${-n} days ago`);
const person = () => S.activePerson();
const toast = (msg) => { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2600); };

// wording that changes between the Caregiver portal and the My Health portal
const poss = (p) => (SELF ? 'Your' : `${esc(p.name)}'s`);
const possL = (p) => (SELF ? 'your' : `${esc(p.name)}'s`);
const pronoun = (p) => (SELF ? 'my' : p?.relationship && /mom|mother|grandma|wife|aunt|sister/i.test(p.relationship) ? 'her' : p?.relationship && /dad|father|grandpa|husband|uncle|brother/i.test(p.relationship) ? 'his' : 'their');
const timeAgo = (iso) => { const m = Math.round((Date.now() - new Date(iso)) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
const clock = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

let view = 'today';
let drugState = { query: '', loading: false, result: null, error: '' };
const interactionCache = new Map(); // key: med names -> result

/* ---------------- top-level render ---------------- */
const TABS = () => [
  ['today', 'Today'], ['meds', SELF ? 'My medicines' : 'Medications'], ['visits', SELF ? 'My appointments' : 'Doctor visits'],
  ['messages', 'Messages'], ['drugs', 'Drug lookup'], ['ask', 'Ask 🎤', 'mobile-only'],
];
function totalUnread() {
  return S.getState().people.reduce((n, x) => n + S.unreadFor(x.id, MY_ROLE, S.getState().myName).length, 0);
}

function render() {
  if (!PORTAL) { document.body.classList.add('chooser'); $('#view').innerHTML = chooserView(); return; }
  const p = person();
  const people = S.getState().people;
  // keep whatever the user is typing when the screen refreshes with new data
  const drafts = [...document.querySelectorAll('#view input[id], #view textarea[id]')].map((el) => [el.id, el.value, document.activeElement === el]);

  document.body.classList.toggle('self-portal', SELF);
  document.documentElement.classList.toggle('self-root', SELF);
  $('#portal-name').textContent = SELF ? 'My Health portal' : 'Caregiver portal';
  const unread = totalUnread();
  document.title = `${unread ? `(${unread}) ` : ''}CareKeeper ${SELF ? 'My Health' : 'Caregiver'}`;
  $('#tabs').innerHTML = TABS().map(([id, label, cls]) => {
    const n = id === 'messages' && p ? S.unreadFor(p.id, MY_ROLE, S.getState().myName).length : 0;
    return `<button class="tab ${cls || ''} ${view === id ? 'active' : ''}" data-view="${id}">${label}${n ? ` <span class="badge">${n}</span>` : ''}</button>`;
  }).join('');
  $('#sync-dot').hidden = !p?.circle;
  $('#sync-dot').className = `sync-dot ${sync.getStatus()}`;
  $('#sync-dot').title = sync.getStatus() === 'offline' ? 'Offline: changes will send when the connection is back' : 'Connected: changes are shared live';

  $('#person-select').innerHTML = people.length
    ? people.map((x) => `<option value="${x.id}" ${x.id === p?.id ? 'selected' : ''}>${esc(x.name)}${x.relationship ? ` (${esc(x.relationship)})` : ''}</option>`).join('')
    : '<option>No one yet</option>';
  $('#person-select').disabled = !people.length;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  document.body.classList.toggle('chat-view', view === 'ask');

  const v = $('#view');
  if (!p && view !== 'drugs' && view !== 'ask') v.innerHTML = welcomeView();
  else if (view === 'today') v.innerHTML = todayView(p);
  else if (view === 'meds') v.innerHTML = medsView(p);
  else if (view === 'visits') v.innerHTML = visitsView(p);
  else if (view === 'messages') v.innerHTML = messagesView(p);
  else if (view === 'drugs') v.innerHTML = drugsView();
  else v.innerHTML = '';
  drafts.forEach(([id, val, focused]) => { const el = document.getElementById(id); if (el && val) el.value = val; if (el && focused) el.focus(); });
  if (view === 'today' && p) runInteractionCard(p);
  if (view === 'messages' && p) { const t = $('#thread'); if (t) t.scrollTop = t.scrollHeight; if (!document.hidden) setTimeout(() => S.markRead(p.id), 0); }
  renderChat();
}

/* ---------------- Portal chooser ---------------- */
function chooserView() {
  return `<div class="chooser-wrap">
    <div class="brand big"><span class="logo">✚</span><div><strong>CareKeeper</strong><small>Medications, refills and doctor visits, shared between you and the people you care for</small></div></div>
    <div class="portal-cards">
      <button class="portal-card" data-action="choose-portal" data-portal="care">
        <span class="portal-emoji">🤝</span><h2>I'm a caregiver</h2>
        <p>I help a parent or loved one with medications and doctor visits.</p><span class="btn primary">Open Caregiver portal →</span></button>
      <button class="portal-card" data-action="choose-portal" data-portal="me">
        <span class="portal-emoji">🧑‍⚕️</span><h2>I manage my own health</h2>
        <p>I want to track my own medicines and appointments, and stay in touch with my family.</p><span class="btn primary">Open My Health portal →</span></button>
    </div>
    <form class="card code-form" data-form="code">
      <label for="code-input"><strong>Got a care code from family?</strong> Enter it to connect.</label>
      <div class="row gap"><input id="code-input" name="code" placeholder="ABCD-EFGH-JKLM" autocomplete="off" required><button class="btn">Connect</button></div>
    </form>
    <p class="muted small center">No account needed. Records stay in your browser unless you choose to share them with family.</p></div>`;
}

function welcomeView() {
  if (SELF) return `<div class="card welcome">
    <h2>Your medicines, refills and appointments, all in one place.</h2>
    <p>Check off your doses, see when refills are due, keep your appointment questions, and ask about any medicine by typing or talking. Answers come from <strong>official FDA drug labels</strong>.</p>
    <p>You can also connect with a family member so they can help, and message them right here.</p>
    <div class="row gap wrap">
      <button class="btn primary" data-action="add-person">Set up my profile</button>
      <button class="btn" data-action="enter-code">I have a care code from family</button>
      <button class="btn ghost" data-action="load-sample">Try a demo</button>
    </div></div>`;
  return `<div class="card welcome">
    <h2>Every medication, refill and doctor visit for the people you care for, in one place.</h2>
    <p>CareKeeper helps family caregivers keep track of an aging parent's prescriptions, refills and appointments.
    It answers medication questions from <strong>official FDA drug labels</strong>, by typing or by voice.</p>
    <p class="muted">Your information stays in this browser. There's no account and nothing is uploaded.</p>
    <div class="row gap">
      <button class="btn primary" data-action="add-person">+ Add the person you care for</button>
      <button class="btn" data-action="load-sample">Try it with a sample family</button>
      <button class="btn ghost" data-action="enter-code">I have a care code</button>
    </div></div>`;
}

/* ---------------- Today ---------------- */
function todayView(p) {
  const today = S.todayISO();
  const active = p.meds.filter((m) => m.active !== false);
  const slots = [];
  active.forEach((m) => (m.times || []).forEach((t) => slots.push({ m, t, taken: S.isDoseTaken(p.id, m.id, t) })));
  slots.sort((a, b) => a.t.localeCompare(b.t));
  const taken = slots.filter((s) => s.taken).length;
  const refills = active.map((m) => ({ m, r: S.refillInfo(m) })).filter((x) => x.r.status === 'due' || x.r.status === 'soon').sort((a, b) => a.r.daysLeft - b.r.daysLeft);
  const upcoming = p.visits.filter((v) => v.date >= today).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const next = upcoming[0];
  const prn = active.filter((m) => !(m.times || []).length);

  return `
  ${SELF ? '' : alertsHTML(p)}
  <div class="page-head"><div><h2>${SELF ? `${greeting()}, ${esc(p.name)}` : `${esc(p.name)}'s day`}</h2><p class="muted">${fmtDate(today, { weekday: 'long', month: 'long', day: 'numeric' })}${p.age ? ` · Age ${esc(p.age)}` : ''}${p.allergies ? ` · Allergies: ${esc(p.allergies)}` : ''}</p></div>
  <div class="row gap wrap">${SELF ? '<button class="btn help-btn" data-action="help">🚨 I need help</button>' : ''}
  ${!p.circle && sync.enabled() ? `<button class="btn" data-action="connect">${SELF ? '👪 Connect with family' : `🔗 Connect with ${esc(p.name)}`}</button>` : ''}
  <button class="btn ghost" data-action="edit-person">Edit profile</button></div></div>

  <div class="stats">
    <div class="stat"><span class="stat-num">${taken}/${slots.length}</span><span class="stat-label">doses ${SELF ? 'taken' : 'given'} today</span></div>
    <div class="stat ${refills.some((x) => x.r.status === 'due') ? 'warn' : ''}"><span class="stat-num">${refills.length}</span><span class="stat-label">refills due this week</span></div>
    <div class="stat"><span class="stat-num">${next ? esc(relDays(S.daysBetween(today, next.date))) : 'None'}</span><span class="stat-label">${next ? `next visit: ${esc(next.specialty || next.doctor)}` : 'upcoming visits'}</span></div>
  </div>

  <div id="interaction-card"></div>

  <div class="grid2">
    <section class="card">
      <h3>${SELF ? "Today's medicines" : "Today's doses"}</h3>
      ${slots.length ? `<ul class="checklist">${slots.map((s) => `
        <li class="${s.taken ? 'done' : ''}">
          <label><input type="checkbox" data-action="toggle-dose" data-med="${s.m.id}" data-time="${s.t}" ${s.taken ? 'checked' : ''}>
          <span class="time">${fmtTime(s.t)}</span> <span><strong>${esc(s.m.name)}</strong> ${esc(s.m.strength || '')}${s.m.instructions ? `<small class="muted"> · ${esc(s.m.instructions)}</small>` : ''}${s.taken ? `<small class="taken"> ✓ taken ${esc(clock(S.getState().doseLog[p.id][today][s.m.id + '@' + s.t]))}</small>` : ''}</span></label>
        </li>`).join('')}</ul>` : '<p class="muted">No scheduled doses. Add medications with times on the Medications tab.</p>'}
      ${prn.length ? `<p class="muted small">As needed: ${prn.map((m) => esc(m.name)).join(', ')}</p>` : ''}
    </section>

    <section class="card">
      <h3>Refills coming up</h3>
      ${refills.length ? `<ul class="list">${refills.map(({ m, r }) => `
        <li><div><strong>${esc(m.name)}</strong> ${esc(m.strength || '')}<br><small class="muted">${daysTxt(r.daysLeft)} · ${refillByTxt(r.refillBy)}${m.refillsLeft !== '' && m.refillsLeft != null ? ` · ${esc(m.refillsLeft)} refills left` : ''}</small></div>
        <div class="row gap wrap end">${SELF && p.circle ? `<button class="btn small primary" data-action="refill-request" data-med="${m.id}">Ask ${esc(S.otherName(p.id, MY_ROLE) || 'family')} to pick up</button>` : ''}
        <button class="btn small" data-action="refilled" data-med="${m.id}">Picked up</button></div></li>`).join('')}</ul>
        ${p.pharmacy ? `<p class="muted small">Pharmacy: ${esc(p.pharmacy)} ${p.pharmacyPhone ? `· <a href="tel:${esc(p.pharmacyPhone)}">${esc(p.pharmacyPhone)}</a>` : ''}</p>` : ''}`
        : '<p class="muted">Nothing is due in the next 7 days.</p>'}
    </section>
  </div>

  <section class="card">
    <h3>Upcoming doctor visits</h3>
    ${upcoming.length ? `<ul class="list">${upcoming.slice(0, 3).map((v) => visitItem(v, today)).join('')}</ul>` : '<p class="muted">No visits scheduled. <a href="#" data-action="add-visit">Add one</a>.</p>'}
  </section>`;
}

function greeting() { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; }

/** Caregiver: unread help / refill requests from the patient, shown on Today. */
function alertsHTML(p) {
  if (!p.circle) return '';
  const help = S.openHelp(p.id, MY_ROLE).slice(-1);
  const refills = S.unreadFor(p.id, MY_ROLE, S.getState().myName).filter((m) => m.kind === 'refill').slice(-2);
  return help.map((m) => `<div class="card alert-red row between wrap">
      <div>🚨 <strong>${esc(m.name || p.name)} asked for help</strong> ${timeAgo(m.created_at)}: ${esc(m.body)}</div>
      <div class="row gap wrap"><button class="btn small primary" data-action="reply-help" data-text="I got your message. Calling you right now.">Reply "Calling you now"</button>
      <button class="btn small" data-action="ack-help">Dismiss</button></div></div>`).join('')
    + refills.map((m) => `<div class="card alert row between wrap">
      <div>💊 <strong>${esc(m.name || p.name)}</strong>: ${esc(m.body)} <small class="muted">${timeAgo(m.created_at)}</small></div>
      <div class="row gap wrap"><button class="btn small primary" data-action="reply-refill" data-text="I'll pick up your refill today 👍">Reply "I'll pick it up"</button>
      <button class="btn small" data-view="messages">Open messages</button></div></div>`).join('');
}

async function runInteractionCard(p) {
  const el = $('#interaction-card'); if (!el) return;
  const meds = p.meds.filter((m) => m.active !== false);
  if (meds.length < 2) return;
  const key = meds.map((m) => m.name.toLowerCase()).sort().join('|');
  if (!interactionCache.has(key)) {
    el.innerHTML = '<div class="card subtle"><span class="spinner"></span> Checking the FDA labels for interactions between these medications…</div>';
    interactionCache.set(key, checkInteractions(meds).catch(() => null));
  }
  const res = await interactionCache.get(key);
  const cur = $('#interaction-card'); if (!cur || person()?.id !== p.id) return;
  if (!res) { cur.innerHTML = ''; return; }
  cur.innerHTML = interactionHTML(res, true);
}

const daysTxt = (n) => (n <= 0 ? 'Out of medicine' : `${n} day${n === 1 ? '' : 's'} left`);
const refillByTxt = (iso) => (iso <= S.todayISO() ? 'refill today' : `refill by ${fmtDate(iso)}`);

function interactionHTML(res, compact = false) {
  if (res.missing.length === res.checked) return `<div class="card subtle">Couldn't reach the FDA drug database to check interactions. Check the internet connection and refresh.</div>`;
  const partial = res.missing.length ? ` <span class="muted small">(No FDA label found for ${esc(res.missing.join(', '))}, so those weren't checked.)</span>` : '';
  if (!res.pairs.length) return `<div class="card ok"><strong>✓ No interactions found between these medications in their FDA labels.</strong> <span class="muted small">This screening only reads label text. Ask the pharmacist to run a full check.</span>${partial}</div>`;
  return `<div class="card alert">
    <h3>⚠️ ${res.pairs.length} possible interaction${res.pairs.length > 1 ? 's' : ''} found in the FDA labels</h3>
    <ul class="list">${res.pairs.map((p) => `<li class="col"><div><strong>${esc(p.pair)}</strong></div>
      <details ${compact ? '' : 'open'}><summary>What the label says</summary>${p.evidence.map((e) => `<blockquote>${esc(e.snippet)}<cite>${esc(e.source)} label, ${esc(e.section)} ${e.url ? `· <a href="${e.url}" target="_blank" rel="noopener">DailyMed</a>` : ''}</cite></blockquote>`).join('')}</details>
      <button class="btn small ghost" data-action="ask" data-q="Explain the interaction between ${esc(p.a)} and ${esc(p.b)}${SELF ? ' for me' : ` for ${esc(person()?.name || 'my parent')}`}. How serious is it, what should I watch for, and what should I ask the doctor?">Explain this</button></li>`).join('')}</ul>
    ${partial}<p class="muted small">Screening from official label text only. Don't stop or change any medicine without talking to the doctor or pharmacist.</p></div>`;
}

/* ---------------- Medications ---------------- */
const statusPill = (r) => ({
  due: `<span class="pill red">Refill now (${r.daysLeft <= 0 ? 'out' : r.daysLeft + 'd left'})</span>`,
  soon: `<span class="pill amber">Refill soon (${r.daysLeft}d)</span>`,
  ok: `<span class="pill green">${r.daysLeft} days left</span>`,
  unknown: '<span class="pill gray">Not tracked</span>',
}[r.status]);

function medsView(p) {
  const meds = p.meds.slice().sort((a, b) => a.name.localeCompare(b.name));
  return `
  <div class="page-head"><div><h2>${poss(p)} ${SELF ? 'medicines' : 'medications'}</h2><p class="muted">${meds.length} on file</p></div>
    <div class="row gap wrap">
      <button class="btn primary" data-action="add-med">+ Add medication</button>
      <button class="btn" data-action="check-interactions">Check interactions</button>
      <button class="btn" data-action="print-meds">Print med list</button>
      <button class="btn" data-action="ics-refills">Add refill reminders to calendar</button>
    </div></div>
  <div id="meds-interactions"></div>
  ${meds.length ? `<div class="med-grid">${meds.map((m) => {
    const r = S.refillInfo(m);
    return `<article class="card med ${m.active === false ? 'inactive' : ''}">
      <div class="med-top"><div><h3>${esc(m.name)} <span class="muted">${esc(m.strength || '')}</span></h3>
      <p class="muted">${esc(m.frequency || '')}${m.times?.length ? ` · ${m.times.map(fmtTime).join(', ')}` : ''}</p></div>${statusPill(r)}</div>
      ${m.purpose ? `<p><strong>For:</strong> ${esc(m.purpose)}</p>` : ''}
      ${m.instructions ? `<p><strong>How:</strong> ${esc(m.instructions)}</p>` : ''}
      <p class="muted small">${m.prescriber ? `Prescribed by ${esc(m.prescriber)}` : ''}${m.lastFilled ? ` · Last filled ${fmtDate(m.lastFilled)}` : ''}${m.daysSupply ? ` · ${esc(m.daysSupply)}-day supply` : ''}${m.refillsLeft !== '' && m.refillsLeft != null ? ` · ${esc(m.refillsLeft)} refills left` : ''}</p>
      <div class="row gap wrap">
        <button class="btn small" data-action="drug-info" data-name="${esc(m.name)}">Side effects & info</button>
        ${r.status !== 'unknown' ? `<button class="btn small" data-action="refilled" data-med="${m.id}">Picked up refill</button>` : ''}
        <button class="btn small ghost" data-action="edit-med" data-med="${m.id}">Edit</button>
        <button class="btn small ghost danger" data-action="delete-med" data-med="${m.id}">Remove</button>
      </div></article>`;
  }).join('')}</div>` : '<div class="card"><p class="muted">No medications yet. Add one to start tracking refills and doses.</p></div>'}`;
}

/* ---------------- Visits ---------------- */
function visitItem(v, today) {
  const d = S.daysBetween(today, v.date);
  return `<li class="col visit">
    <div class="row between"><div><strong>${esc(v.specialty || 'Visit')}</strong> with ${esc(v.doctor || '')}<br>
    <small class="muted">${fmtDate(v.date)} ${fmtTime(v.time)} · ${relDays(d)}${v.location ? ` · ${esc(v.location)}` : ''}</small></div>
    <div class="row gap wrap"><button class="btn small" data-action="prep-visit" data-visit="${v.id}">Prepare questions with AI</button>
    <button class="btn small ghost" data-action="print-visit" data-visit="${v.id}">Print visit sheet</button>
    <button class="btn small ghost" data-action="edit-visit" data-visit="${v.id}">Edit</button></div></div>
    ${v.reason ? `<p><strong>Reason:</strong> ${esc(v.reason)}</p>` : ''}
    ${v.questions ? `<p><strong>Questions to ask:</strong></p><ul class="q">${v.questions.split('\n').filter(Boolean).map((q) => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
  </li>`;
}
function visitsView(p) {
  const today = S.todayISO();
  const up = p.visits.filter((v) => v.date >= today).sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const past = p.visits.filter((v) => v.date < today).sort((a, b) => b.date.localeCompare(a.date));
  return `
  <div class="page-head"><div><h2>${poss(p)} ${SELF ? 'appointments' : 'doctor visits'}</h2></div>
  <div class="row gap wrap"><button class="btn primary" data-action="add-visit">+ Add visit</button>
  <button class="btn" data-action="ics-visits">Add visits to calendar</button></div></div>
  <section class="card"><h3>Upcoming</h3>${up.length ? `<ul class="list">${up.map((v) => visitItem(v, today)).join('')}</ul>` : '<p class="muted">No upcoming visits.</p>'}</section>
  <section class="card"><h3>Past visits & notes</h3>${past.length ? `<ul class="list">${past.map((v) => `<li class="col"><div class="row between"><div><strong>${esc(v.specialty || 'Visit')}</strong> with ${esc(v.doctor)}<br><small class="muted">${fmtDate(v.date, { month: 'short', day: 'numeric', year: 'numeric' })}</small></div>
    <button class="btn small ghost" data-action="edit-visit" data-visit="${v.id}">Edit / add notes</button></div>
    ${v.notes ? `<p>${esc(v.notes)}</p>` : '<p class="muted small">No notes. Add what the doctor said so you can find it later.</p>'}</li>`).join('')}</ul>` : '<p class="muted">No past visits yet.</p>'}</section>`;
}

/* ---------------- Drug lookup ---------------- */
function drugsView() {
  const p = person();
  const d = drugState;
  let body = '';
  if (d.loading) body = '<div class="card"><span class="spinner"></span> Looking up the official FDA label…</div>';
  else if (d.error) body = `<div class="card alert">${esc(d.error)}</div>`;
  else if (d.result) body = drugResultHTML(d.result);
  else body = `<div class="card subtle"><p>Search any medication to see what its official <strong>FDA label</strong> says about side effects, interactions and use in older adults. You'll also see the most-reported problems in FDA adverse event reports, any recent recalls, and links to WebMD, MedlinePlus and research.</p></div>`;
  return `
  <div class="page-head"><div><h2>Drug lookup</h2><p class="muted">Sources: openFDA, DailyMed, FAERS, RxNorm (NIH)</p></div></div>
  <form class="search" data-form="drug-search">
    <input id="drug-q" name="q" list="med-names" placeholder="e.g. warfarin, Eliquis, metformin" value="${esc(d.query)}" autocomplete="off" required>
    <datalist id="med-names">${(p?.meds || []).map((m) => `<option value="${esc(m.name)}">`).join('')}</datalist>
    <button class="btn primary">Look up</button>
  </form>
  ${p?.meds?.length ? `<div class="chips">${p.meds.map((m) => `<button class="chip" data-action="drug-info" data-name="${esc(m.name)}">${esc(m.name)}</button>`).join('')}</div>` : ''}
  ${body}`;
}

function section(title, text, open = false, n = 2500) {
  if (!text) return '';
  return `<details class="sec" ${open ? 'open' : ''}><summary>${title}</summary><p>${esc(trimText(text, n))}</p></details>`;
}

function drugResultHTML({ label, reactions, recalls, correctedFrom }) {
  const s = label.sections;
  const p = person();
  const onList = p?.meds?.some((m) => m.name.toLowerCase().includes(label.name.toLowerCase().split(' ')[0]));
  const max = Math.max(1, ...reactions.map((r) => r.count));
  return `
  <article class="card drug">
    ${correctedFrom ? `<p class="muted small">Showing results for <strong>${esc(label.name)}</strong> (you searched "${esc(correctedFrom)}")</p>` : ''}
    <div class="row between wrap"><div><h2>${esc(label.name)}${label.brand && label.brand.toLowerCase() !== label.name.toLowerCase() ? ` <span class="muted">(${esc(label.brand)})</span>` : ''}</h2>
    <p class="muted">${label.rx ? 'Prescription' : 'Over the counter'}${label.pharmClasses.length ? ` · ${esc(label.pharmClasses.slice(0, 2).join(', '))}` : ''}${label.manufacturer ? ` · Label from ${esc(label.manufacturer)}` : ''}</p></div>
    <div class="row gap wrap"><button class="btn small primary" data-action="ask" data-q="What should I know about ${esc(label.name)}${p ? (SELF ? ', given my other medicines and conditions' : ` for ${esc(p.name)}, given the other medications and conditions on file`) : ''}? What side effects should I watch for?">Ask the AI about this</button>
    ${p && !onList ? `<button class="btn small" data-action="add-med-named" data-name="${esc(label.name)}">+ Add to ${possL(p)} meds</button>` : ''}</div></div>
    ${s.boxed_warning ? `<div class="boxed"><strong>⚠️ FDA boxed warning</strong><p>${esc(trimText(s.boxed_warning, 700))}</p></div>` : ''}
    ${section('What it is used for', s.indications, true, 800)}
    ${section('Side effects', s.adverse_reactions, true, 1800)}
    ${section('Use in older adults (65+)', s.geriatric_use, true, 1200)}
    ${section('Drug interactions', s.drug_interactions)}
    ${section('Warnings & precautions', s.warnings)}
    ${section('Do not use if (contraindications)', s.contraindications, false, 1000)}
    ${section('Dosage (as written on the label)', s.dosage, false, 1500)}
    ${section('What to tell patients', s.patient_info)}
  </article>
  <div class="grid2">
    <section class="card"><h3>Most-reported problems</h3><p class="muted small">From the FDA Adverse Event Reporting System. A report doesn't prove the drug caused the problem.</p>
      ${reactions.length ? `<ul class="bars">${reactions.map((r) => `<li><span class="bar-label">${esc(r.term)}</span><span class="bar"><span style="width:${(r.count / max) * 100}%"></span></span><span class="bar-num">${r.count.toLocaleString()}</span></li>`).join('')}</ul>` : '<p class="muted">No report data found.</p>'}</section>
    <section class="card"><h3>Recent FDA recalls</h3>
      ${recalls.length ? `<ul class="list">${recalls.map((r) => `<li class="col"><div><span class="pill ${r.classification === 'Class I' ? 'red' : 'amber'}">${esc(r.classification)}</span> <small class="muted">${esc(r.date)} · ${esc(r.status)} · ${esc(r.firm)}</small></div><small>${esc(trimText(r.reason, 220))}</small></li>`).join('')}</ul><p class="muted small">Recalls usually affect specific lots or makers. Check the pill bottle and ask the pharmacy.</p>` : '<p class="muted">No recent recalls found mentioning this drug.</p>'}</section>
  </div>
  <section class="card"><h3>Read more</h3><div class="row gap wrap">${drugLinks(label.name, label).map((l) => `<a class="btn small ghost" href="${l.url}" target="_blank" rel="noopener">${esc(l.title)} ↗</a>`).join('')}</div></section>`;
}

async function lookupDrug(name) {
  view = 'drugs';
  drugState = { query: name, loading: true, result: null, error: '' };
  render();
  try {
    const r = await getLabel(name);
    if (!r) { drugState = { query: name, loading: false, result: null, error: `No FDA label found for "${name}". Check the spelling or try the generic name.` }; }
    else {
      const [reactions, recalls] = await Promise.all([getReportedReactions(r.label.generic || r.label.name), getRecalls(r.label.generic || r.label.name)]);
      drugState = { query: name, loading: false, result: { label: r.label, reactions, recalls, correctedFrom: r.correctedFrom }, error: '' };
    }
  } catch (e) {
    drugState = { query: name, loading: false, result: null, error: `Couldn't reach the FDA database (${e.message}). Check the internet connection and try again.` };
  }
  if (view === 'drugs') render();
}

/* ---------------- Chat ---------------- */
let busy = false;
function suggestions(p) {
  if (!p) return ['What are common side effects of metformin?', 'Is it safe to take ibuprofen with warfarin?', 'What should older adults know about sleeping pills?'];
  const meds = p.meds.filter((m) => m.active !== false);
  const her = pronoun(p);
  const out = [];
  if (SELF) {
    if (meds.length >= 2) {
      const prn = meds.find((m) => !(m.times || []).length) || meds[meds.length - 1];
      const key = meds.find((m) => m !== prn && /thinner|anticoag|warfarin|eliquis|apixaban|xarelto/i.test(`${m.name} ${m.purpose}`)) || meds.find((m) => m !== prn);
      out.push(`Can I take ${prn.name} with my ${key.name}?`);
    }
    if (meds[0]) out.push(`What side effects of ${meds[0].name} should I watch for?`);
    out.push('Which of my medicines need a refill this week?');
    out.push('I feel dizzy when I stand up. Could my medicines cause that?');
    return out.slice(0, 4);
  }
  if (meds.length >= 2) {
    const prn = meds.find((m) => !(m.times || []).length) || meds[meds.length - 1];
    const pick = (re) => meds.find((m) => m !== prn && re.test(`${m.name} ${m.purpose}`));
    const key = pick(/thinner|anticoag|warfarin|eliquis|apixaban|xarelto|clopidogrel/i) || pick(/heart|blood pressure|diabetes/i) || meds.find((m) => m !== prn);
    out.push(`Can ${p.name} take ${prn.name} with ${her} ${key.name}?`);
  }
  if (meds[0]) out.push(`What side effects of ${meds[0].name} should I watch for at ${p.age || 'her'} years old?`);
  out.push(`Which of ${her} medications need a refill this week?`);
  out.push(`${p.name} feels dizzy when standing up. Could any of ${her} meds cause that?`);
  return out.slice(0, 4);
}

function renderChat() {
  const p = person();
  const pid = p?.id || '_none';
  const msgs = S.chatFor(pid);
  $('#chat-who').textContent = p ? (SELF ? 'About your medicines' : `About ${p.name}'s care`) : 'Medication questions';
  $('#speak-toggle').checked = !!S.getState().settings.speak;
  $('#ai-mode').textContent = CONFIG.AI_ENDPOINT ? 'AI + FDA data' : 'FDA data mode';
  $('#ai-mode').title = CONFIG.AI_ENDPOINT ? 'Answers by Claude, grounded in FDA labels' : 'No AI endpoint configured: answers come directly from FDA label text';
  const box = $('#messages');
  box.innerHTML = (msgs.length ? '' : `<div class="msg bot intro"><p>Hi! Ask me anything about ${p ? possL(p) : 'any'} medications, side effects, interactions or health conditions. Type, or tap the 🎤 and talk.</p>
    <div class="chips">${suggestions(p).map((s) => `<button class="chip" data-action="ask" data-q="${esc(s)}">${esc(s)}</button>`).join('')}</div></div>`)
    + msgs.map((m) => msgHTML(m)).join('')
    + (busy ? '<div class="msg bot"><span class="typing"><i></i><i></i><i></i></span> <small class="muted">Checking FDA data…</small></div>' : '');
  box.scrollTop = box.scrollHeight;
}

function msgHTML(m) {
  if (m.role === 'user') return `<div class="msg user">${esc(m.content)}</div>`;
  const links = [...(m.sources || []), ...readingLinks(m.drugs || [])];
  return `<div class="msg bot">${m.emergency ? `<div class="emergency">${md(m.emergency)}</div>` : ''}${md(m.content)}
    ${links.length ? `<div class="sources"><span>Sources:</span>${links.map((s) => `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>`).join('')}</div>` : ''}
    <div class="msg-tools"><button class="link" data-action="speak" data-text="${esc(speakable(m.content))}">🔊 Read aloud</button>${m.mode === 'offline' ? '<small class="muted">· answered from FDA label text</small>' : ''}</div></div>`;
}

async function sendQuestion(q) {
  q = (q || '').trim(); if (!q || busy) return;
  const p = person(); const pid = p?.id || '_none';
  const history = S.chatFor(pid).map((m) => ({ role: m.role, content: m.content }));
  S.pushChat(pid, { role: 'user', content: q });
  if (window.matchMedia('(max-width: 900px)').matches && view !== 'ask') { view = 'ask'; render(); }
  busy = true; renderChat();
  const emergency = emergencyNotice(q);
  let res;
  try { res = await ask(q, p, history); } catch (e) { res = { text: `Sorry, something went wrong: ${e.message}`, sources: [], mode: 'offline', drugs: [] }; }
  busy = false;
  S.pushChat(pid, { role: 'assistant', content: res.text, sources: res.sources, drugs: res.drugs, mode: res.mode, emergency });
  if (S.getState().settings.speak) speak((emergency ? speakable(emergency) + ' ' : '') + speakable(res.text));
}

/* ---------------- Voice ---------------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null; let listening = false;
/** Speech-to-text into an input. onFinal(text) is called when the person stops talking (or null to just fill the box). */
function startListening(inputId = 'chat-input', micId = 'mic', onFinal = sendQuestion) {
  if (!SR) { toast('Voice input works in Chrome or Edge. You can still type.'); return; }
  if (listening) { rec.stop(); return; }
  speechSynthesis?.cancel();
  rec = new SR(); rec.lang = 'en-US'; rec.interimResults = true; rec.continuous = false;
  const input = document.getElementById(inputId); const mic = document.getElementById(micId);
  const ph = input.placeholder;
  rec.onstart = () => { listening = true; mic?.classList.add('on'); input.placeholder = 'Listening… speak now'; };
  rec.onresult = (e) => {
    const text = [...e.results].map((r) => r[0].transcript).join('');
    input.value = text;
    if (e.results[e.results.length - 1].isFinal && onFinal) { input.value = ''; onFinal(text); }
  };
  rec.onerror = (e) => { toast(e.error === 'not-allowed' ? 'Microphone blocked. Allow mic access in the address bar.' : e.error === 'no-speech' ? "I didn't hear anything. Try again." : 'Voice error: ' + e.error); };
  rec.onend = () => { listening = false; document.getElementById(micId)?.classList.remove('on'); const i = document.getElementById(inputId); if (i) { i.placeholder = ph; i.focus(); } };
  rec.start();
}
function speak(text) {
  if (!('speechSynthesis' in window) || !text) return;
  speechSynthesis.cancel();
  const chunks = text.match(/[^.!?]+[.!?]*/g) || [text]; // Chrome cuts off long utterances
  const voice = speechSynthesis.getVoices().find((v) => /en-US/.test(v.lang) && /Google|Samantha|Aria|Jenny|Natural/i.test(v.name)) || speechSynthesis.getVoices().find((v) => /^en/.test(v.lang));
  chunks.forEach((c) => { const u = new SpeechSynthesisUtterance(c.trim()); u.rate = 0.97; if (voice) u.voice = voice; speechSynthesis.speak(u); });
  $('#stop-speak').hidden = false;
  const check = setInterval(() => { if (!speechSynthesis.speaking) { $('#stop-speak').hidden = true; clearInterval(check); } }, 400);
}

/* ---------------- Messages (care circle) ---------------- */
const QUICK = {
  patient: ['I took my morning medicines ✓', 'I took my evening medicines ✓', 'Please call me when you can', "I'm not feeling well today", 'Everything is fine today 😊'],
  caregiver: ['Did you take your evening medicines?', "I'll pick up your refill today", 'Calling you in a few minutes', 'Remember your appointment tomorrow', 'Love you! ❤️'],
};

function messagesView(p) {
  if (!p.circle) {
    return `<div class="page-head"><div><h2>Messages</h2></div></div>
    <div class="card welcome">
      <h2>${SELF ? 'Stay in touch with the family member who helps you' : `Give ${esc(p.name)} a portal of their own`}</h2>
      <p>${SELF
        ? 'Invite a son, daughter or other caregiver. They\'ll see your medicines, refills and appointments, see when you check off a dose, and you can message each other here, including a one-tap <strong>"Please pick up my refill"</strong> and an <strong>"I need help"</strong> button.'
        : `${esc(p.name)} gets the <strong>My Health portal</strong>, a simpler, large-print view to check off doses, see appointments, ask the AI and message you. You'll see every dose ${esc(p.name)} checks off, refill requests and help alerts here, live.`}</p>
      ${sync.enabled()
        ? `<button class="btn primary" data-action="connect">${SELF ? '👪 Invite a family caregiver' : `🔗 Connect with ${esc(p.name)}`}</button>`
        : '<p class="muted">Sharing and messaging need the CareKeeper server. Add the Worker URL in <code>js/config.js</code> (see README).</p>'}
    </div>`;
  }
  const me = S.getState().myName;
  const msgs = S.messagesFor(p.id);
  const other = S.otherName(p.id, MY_ROLE);
  return `
  <div class="page-head"><div><h2>Messages</h2><p class="muted">${SELF ? (other ? `With ${esc(other)} and your care circle` : 'With your care circle') : `With ${esc(p.name)} and other caregivers`} · <span class="live">● live</span></p></div>
    <div class="row gap wrap">${p.circle.invites ? '<button class="btn small" data-action="show-invites">Invite links</button>' : ''}
    <button class="btn small ghost danger" data-action="stop-sharing">Stop sharing on this device</button></div></div>
  <div class="card thread-card">
    <div id="thread" class="thread">${msgs.length ? msgs.map((m) => msgBubble(m, me)).join('') : '<p class="muted center">No messages yet. Say hello!</p>'}</div>
    <div class="chips quick">${QUICK[MY_ROLE].map((q) => `<button class="chip" data-action="quick-msg" data-text="${esc(q)}">${esc(q)}</button>`).join('')}</div>
    <form class="msg-input" data-form="msg">
      <button type="button" id="msg-mic" class="mic" data-action="msg-mic" aria-label="Speak your message">🎤</button>
      <input id="msg-input" autocomplete="off" placeholder="Write a message${SELF && other ? ` to ${esc(other)}` : ''}…" aria-label="Message">
      <button class="btn primary">Send</button>
    </form>
  </div>`;
}

function msgBubble(m, me) {
  if (m.kind === 'system') return `<div class="m-system">${esc(m.body)} · ${timeAgo(m.created_at)}</div>`;
  const mine = m.role === MY_ROLE && m.name === me;
  const who = mine ? 'You' : `${esc(m.name || (m.role === 'patient' ? 'Patient' : 'Caregiver'))}${m.role === 'caregiver' && SELF ? '' : ''}`;
  const tag = m.kind === 'help' ? '<span class="m-tag red">🚨 Help request</span>' : m.kind === 'refill' ? '<span class="m-tag amber">💊 Refill request</span>' : '';
  return `<div class="m ${mine ? 'mine' : 'theirs'} ${m.kind}">
    <div class="m-meta">${who} · ${clock(m.created_at)} <span class="muted">${timeAgo(m.created_at)}</span></div>
    <div class="m-body">${tag}${esc(m.body)}</div></div>`;
}

function sendMsg(kind, body) {
  const p = person(); body = (body || '').trim();
  if (!p?.circle || !body) return;
  sync.sendMessage(p, kind, body);
}

/* ---- connect / invite / join ---- */
function askName(then) {
  const st = S.getState();
  const guess = st.myName || (SELF ? person()?.name : '') || '';
  openForm({
    title: 'Your name',
    fields: [{ name: 'name', label: SELF ? 'Your first name (shown to your family)' : 'Your first name (shown in messages)', value: guess, required: true, placeholder: SELF ? 'Margaret' : 'Kevin', full: true }],
    submitLabel: 'Continue',
    onSubmit: (d) => { S.setMyName(d.name); setTimeout(then, 0); },
  });
}

async function connect() {
  const p = person(); if (!p) return;
  if (!sync.enabled()) { toast('Add the CareKeeper server URL in js/config.js first (see README).'); return; }
  if (!S.getState().myName) return askName(connect);
  try {
    toast('Creating a private care circle…');
    const d = await sync.createCircle(p, MY_ROLE);
    askNotifications();
    showInvites(d.invites);
  } catch (e) { alert(`Couldn't connect: ${e.message}`); }
}

function showInvites(invites) {
  const p = person(); invites ||= p?.circle?.invites; if (!invites) return;
  const otherRole = SELF ? 'caregiver' : 'patient';
  const link = portalUrl(SELF ? 'care' : 'me', `#join=${invites[otherRole]}`);
  const cgLink = portalUrl('care', `#join=${invites.caregiver}`);
  const dlg = $('#dlg');
  dlg.innerHTML = `<div class="form">
    <h3>${SELF ? 'Invite your family caregiver' : `Invite ${esc(p.name)} to the My Health portal`}</h3>
    <p>Send this private link by text or email. ${SELF ? 'It opens their Caregiver portal' : `It opens ${esc(p.name)}'s own simple portal`}, already connected to you.</p>
    <div class="invite"><input readonly value="${esc(link)}" id="inv-link"><button class="btn small" data-action="copy" data-text="${esc(link)}">Copy</button>
      <a class="btn small primary" href="${esc(link)}" target="_blank" rel="noopener">Open in new tab</a></div>
    <p>Or read them this <strong>care code</strong> over the phone (they choose "I have a care code"):</p>
    <p class="care-code">${sync.formatCode(invites[otherRole])}</p>
    ${!SELF ? `<details><summary>Invite another caregiver (brother, sister, aide…)</summary>
      <div class="invite"><input readonly value="${esc(cgLink)}"><button class="btn small" data-action="copy" data-text="${esc(cgLink)}">Copy</button></div>
      <p class="muted small">Care code: <strong>${sync.formatCode(invites.caregiver)}</strong></p></details>` : ''}
    <p class="muted small">Anyone with this link or code can see and edit ${possL(p)} medication record, so share it only with people you trust.</p>
    <div class="row end"><button class="btn primary" data-close>Done</button></div></div>`;
  dlg.querySelector('[data-close]').onclick = () => dlg.close();
  dlg.showModal();
}

function enterCode() {
  openForm({
    title: 'Enter a care code',
    fields: [{ name: 'code', label: 'Care code', placeholder: 'ABCD-EFGH-JKLM', required: true, full: true, hint: 'Your family member can find it under Messages → Invite links.' }],
    submitLabel: 'Connect',
    onSubmit: (d) => setTimeout(() => routeCode(d.code), 0),
  });
}

/** A code was typed somewhere: find out which portal it belongs to, then join there. */
async function routeCode(code) {
  if (!sync.enabled()) { alert('Sharing needs the CareKeeper server URL in js/config.js (see README).'); return; }
  try {
    const d = await sync.peek(code);
    const want = d.role === 'patient' ? 'me' : 'care';
    if (want !== PORTAL) { goToPortal(want, `#join=${code.replace(/[^A-Za-z0-9]/g, '')}`); return; }
    joinCircle(code);
  } catch (e) { alert(e.message); }
}

async function joinCircle(code) {
  const st = S.getState();
  if (!st.myName) return askName(() => joinCircle(code));
  try {
    const d = await sync.peek(code);
    const want = d.role === 'patient' ? 'me' : 'care';
    if (want !== PORTAL) { goToPortal(want, `#join=${code}`); return; }
    const existing = st.people.find((x) => x.circle?.id === d.circleId);
    if (existing) { S.setCircle(existing.id, { ...existing.circle, token: code.toUpperCase().replace(/[^A-Z0-9]/g, '') }); S.setActive(existing.id); toast('Already connected'); return; }
    if (SELF && st.people.length && !confirm('Connecting will replace the records on this device with the shared record from your family. Continue?')) return;
    const j = await sync.join(code);
    const pp = S.addSharedPerson(j.data, { id: j.circleId, token: code.toUpperCase().replace(/[^A-Z0-9]/g, ''), role: j.role, version: j.version }, { replaceAll: SELF });
    await sync.pollOne(pp.id).catch(() => {});
    interactionCache.clear();
    view = SELF ? 'today' : 'messages';
    render();
    askNotifications();
    toast(SELF ? 'Connected with your family ✓' : `Connected with ${j.data.name} ✓`);
  } catch (e) { alert(`Couldn't connect: ${e.message}`); }
}

/* ---- help button (My Health portal) ---- */
function helpDialog() {
  const p = person();
  const dlg = $('#dlg');
  dlg.innerHTML = `<div class="form help-dialog">
    <h3>Do you need help?</h3>
    <a class="btn big red" href="tel:911">📞 Emergency: call 911</a>
    <p class="muted small">Chest pain, trouble breathing, signs of stroke, a bad fall or heavy bleeding: call 911.<br>Took too much medicine or the wrong one? Poison Control: <a href="tel:18002221222">1-800-222-1222</a></p>
    ${p?.circle ? `<button class="btn big primary" data-action="send-help">💬 Ask ${esc(S.otherName(p.id, MY_ROLE) || 'my family')} to call me</button>` : '<p>Connect with a family member (Messages tab) to send them a help alert from here.</p>'}
    <div class="row end"><button class="btn ghost" data-close>Cancel</button></div></div>`;
  dlg.querySelector('[data-close]').onclick = () => dlg.close();
  dlg.showModal();
}

/* ---- notifications for new messages ---- */
function askNotifications() {
  try { if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission(); } catch (e) { /* ignore */ }
}
function onNewMessages(p, added) {
  const me = S.getState().myName;
  const incoming = added.filter((m) => m.kind !== 'system' && !(m.role === MY_ROLE && m.name === me));
  if (!incoming.length) return;
  const last = incoming[incoming.length - 1];
  const text = `${last.kind === 'help' ? '🚨 ' : last.kind === 'refill' ? '💊 ' : ''}${last.name || p.name}: ${last.body}`;
  if (!(view === 'messages' && person()?.id === p.id && !document.hidden)) toast(text);
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    try { new Notification(last.kind === 'help' ? 'Help request: CareKeeper' : 'CareKeeper message', { body: text }); } catch (e) { /* ignore */ }
  }
  if (last.kind === 'help' && !SELF) document.body.classList.add('flash');
  setTimeout(() => document.body.classList.remove('flash'), 3000);
}

/* ---------------- Dialog forms ---------------- */
function openForm({ title, fields, submitLabel = 'Save', onSubmit, extra = '' }) {
  const dlg = $('#dlg');
  dlg.innerHTML = `<form method="dialog" class="form">
    <h3>${esc(title)}</h3>
    <div class="fields">${fields.map((f) => fieldHTML(f)).join('')}</div>
    ${extra}
    <div class="row gap end"><button type="button" class="btn ghost" data-close>Cancel</button><button class="btn primary" value="ok">${esc(submitLabel)}</button></div></form>`;
  dlg.querySelector('[data-close]').onclick = () => dlg.close();
  dlg.querySelector('form').onsubmit = (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target).entries());
    onSubmit(data); dlg.close();
  };
  const freq = dlg.querySelector('[name=frequency]');
  if (freq) freq.onchange = () => { const t = dlg.querySelector('[name=times]'); t.value = (S.FREQUENCIES[freq.value] || []).join(', '); };
  dlg.showModal();
  dlg.querySelector('input,select,textarea')?.focus();
}
function fieldHTML(f) {
  const v = esc(f.value ?? '');
  const common = `name="${f.name}" id="f-${f.name}" ${f.required ? 'required' : ''} placeholder="${esc(f.placeholder || '')}"`;
  let input;
  if (f.type === 'textarea') input = `<textarea ${common} rows="${f.rows || 3}">${v}</textarea>`;
  else if (f.type === 'select') input = `<select ${common}>${f.options.map((o) => `<option ${o === f.value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
  else input = `<input type="${f.type || 'text'}" ${common} value="${v}" ${f.min != null ? `min="${f.min}"` : ''}>`;
  return `<label class="field ${f.full ? 'full' : ''}"><span>${esc(f.label)}</span>${input}${f.hint ? `<small class="muted">${esc(f.hint)}</small>` : ''}</label>`;
}

function personForm(p = {}) {
  openForm({
    title: p.id ? (SELF ? 'Edit my profile' : `Edit ${p.name}`) : (SELF ? 'Set up my profile' : 'Add someone you care for'),
    fields: [
      { name: 'name', label: 'Name', value: p.name, required: true, placeholder: 'Margaret' },
      ...(SELF ? [] : [{ name: 'relationship', label: 'Relationship to you', value: p.relationship, placeholder: 'Mom' }]),
      { name: 'age', label: 'Age', type: 'number', value: p.age, min: 0 },
      { name: 'allergies', label: 'Allergies', value: p.allergies, placeholder: 'Penicillin' },
      { name: 'conditions', label: 'Health conditions', value: p.conditions, full: true, placeholder: 'Diabetes, high blood pressure…' },
      { name: 'doctor', label: 'Primary doctor', value: p.doctor },
      { name: 'pharmacy', label: 'Pharmacy', value: p.pharmacy },
      { name: 'pharmacyPhone', label: 'Pharmacy phone', type: 'tel', value: p.pharmacyPhone },
      { name: 'notes', label: 'Notes', type: 'textarea', value: p.notes, full: true, rows: 2 },
    ],
    extra: p.id ? `<p class="small"><a href="#" class="danger" data-action="delete-person">Delete ${esc(p.name)} and all their records</a></p>` : '',
    onSubmit: (d) => {
      if (SELF) { d.relationship = 'self'; if (!S.getState().myName) S.setMyName(d.name); }
      S.upsertPerson({ ...(p.id ? { id: p.id } : {}), ...d }); toast('Saved');
    },
  });
}

function medForm(m = {}) {
  const p = person(); if (!p) return;
  openForm({
    title: m.id ? `Edit ${m.name}` : 'Add a medication',
    fields: [
      { name: 'name', label: 'Medication name', value: m.name, required: true, placeholder: 'Metformin' },
      { name: 'strength', label: 'Strength', value: m.strength, placeholder: '500 mg' },
      { name: 'frequency', label: 'How often', type: 'select', options: Object.keys(S.FREQUENCIES), value: m.frequency || 'Once daily (morning)' },
      { name: 'times', label: 'Dose times (24h)', value: (m.times || S.FREQUENCIES[m.frequency || 'Once daily (morning)']).join(', '), placeholder: '08:00, 20:00', hint: 'Comma separated. Leave empty for as-needed.' },
      { name: 'purpose', label: 'What it is for', value: m.purpose, placeholder: 'Blood pressure' },
      { name: 'prescriber', label: 'Prescribed by', value: m.prescriber },
      { name: 'instructions', label: 'Instructions', value: m.instructions, full: true, placeholder: 'Take with food' },
      { name: 'lastFilled', label: 'Last filled', type: 'date', value: m.lastFilled ?? S.todayISO() },
      { name: 'daysSupply', label: 'Days supply', type: 'number', value: m.daysSupply ?? 30, min: 0 },
      { name: 'refillsLeft', label: 'Refills left', type: 'number', value: m.refillsLeft, min: 0 },
    ],
    onSubmit: (d) => {
      d.times = d.times.split(/[,\s]+/).map((t) => t.trim()).filter((t) => /^\d{1,2}:\d{2}$/.test(t)).map((t) => t.padStart(5, '0'));
      S.upsertMed(p.id, { ...(m.id ? { id: m.id } : {}), ...d });
      toast(m.id ? 'Medication updated' : `${d.name} added`);
    },
  });
}

function visitForm(v = {}) {
  const p = person(); if (!p) return;
  openForm({
    title: v.id ? 'Edit visit' : 'Add a doctor visit',
    fields: [
      { name: 'doctor', label: 'Doctor', value: v.doctor, required: true, placeholder: 'Dr. Patel' },
      { name: 'specialty', label: 'Specialty', value: v.specialty, placeholder: 'Cardiology' },
      { name: 'date', label: 'Date', type: 'date', value: v.date || S.todayISO(), required: true },
      { name: 'time', label: 'Time', type: 'time', value: v.time },
      { name: 'location', label: 'Location', value: v.location, full: true },
      { name: 'reason', label: 'Reason for visit', value: v.reason, full: true },
      { name: 'questions', label: 'Questions to ask (one per line)', type: 'textarea', value: v.questions, full: true },
      { name: 'notes', label: 'Notes after the visit', type: 'textarea', value: v.notes, full: true },
    ],
    extra: v.id ? '<p class="small"><a href="#" class="danger" data-action="delete-visit" data-visit="' + v.id + '">Delete this visit</a></p>' : '',
    onSubmit: (d) => { S.upsertVisit(p.id, { ...(v.id ? { id: v.id } : {}), ...d }); toast('Visit saved'); },
  });
}

/* ---------------- Print & calendar ---------------- */
function printHTML(html) {
  const area = $('#print-area');
  area.innerHTML = html;
  document.body.classList.add('printing');
  const done = () => { document.body.classList.remove('printing'); window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  setTimeout(() => window.print(), 50);
}
function medTableHTML(p) {
  return `<table><thead><tr><th>Medication</th><th>Strength</th><th>When</th><th>For</th><th>Prescriber</th></tr></thead><tbody>
    ${p.meds.filter((m) => m.active !== false).map((m) => `<tr><td>${esc(m.name)}</td><td>${esc(m.strength || '')}</td><td>${esc(m.frequency || '')}${m.times?.length ? ` (${m.times.map(fmtTime).join(', ')})` : ''}</td><td>${esc(m.purpose || '')}</td><td>${esc(m.prescriber || '')}</td></tr>`).join('')}</tbody></table>`;
}
function headerHTML(p, title) {
  return `<h1>${esc(title)}</h1><p><strong>${esc(p.name)}</strong>${p.age ? `, age ${esc(p.age)}` : ''} · Printed ${fmtDate(S.todayISO(), { month: 'long', day: 'numeric', year: 'numeric' })}</p>
  <p><strong>Allergies:</strong> ${esc(p.allergies || 'None listed')}<br><strong>Conditions:</strong> ${esc(p.conditions || '-')}<br><strong>Pharmacy:</strong> ${esc(p.pharmacy || '-')} ${esc(p.pharmacyPhone || '')}</p>`;
}
function printMeds(p) { printHTML(`${headerHTML(p, 'Medication list')}${medTableHTML(p)}<p class="foot">Made with CareKeeper. Bring this list to every appointment and pharmacy visit.</p>`); }
function printVisit(p, v) {
  printHTML(`${headerHTML(p, `Visit: ${v.specialty || ''} with ${v.doctor}`)}<p><strong>When:</strong> ${fmtDate(v.date, { weekday: 'long', month: 'long', day: 'numeric' })} ${fmtTime(v.time)} · ${esc(v.location || '')}<br><strong>Reason:</strong> ${esc(v.reason || '')}</p>
  <h2>Current medications</h2>${medTableHTML(p)}
  <h2>Questions to ask</h2><ol>${(v.questions || '').split('\n').filter(Boolean).map((q) => `<li>${esc(q)}</li>`).join('') || '<li></li><li></li><li></li>'}</ol>
  <h2>Notes from the doctor</h2><div class="lines"></div>`);
}

function icsEscape(s = '') { return String(s).replace(/[\\;,]/g, (c) => '\\' + c).replace(/\n/g, '\\n'); }
function downloadICS(events, filename) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CareKeeper//EN', 'CALSCALE:GREGORIAN'];
  events.forEach((e, i) => {
    lines.push('BEGIN:VEVENT', `UID:${stamp}-${i}@carekeeper`, `DTSTAMP:${stamp}`);
    if (e.time) {
      const start = `${e.date.replace(/-/g, '')}T${e.time.replace(':', '')}00`;
      const endD = new Date(`${e.date}T${e.time}:00`); endD.setHours(endD.getHours() + 1);
      const end = `${S.todayISO(endD).replace(/-/g, '')}T${String(endD.getHours()).padStart(2, '0')}${String(endD.getMinutes()).padStart(2, '0')}00`;
      lines.push(`DTSTART:${start}`, `DTEND:${end}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${e.date.replace(/-/g, '')}`, `DTEND;VALUE=DATE:${S.addDays(e.date, 1).replace(/-/g, '')}`);
    }
    lines.push(`SUMMARY:${icsEscape(e.title)}`, `DESCRIPTION:${icsEscape(e.desc || '')}`);
    if (e.location) lines.push(`LOCATION:${icsEscape(e.location)}`);
    lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${icsEscape(e.title)}`, `TRIGGER:${e.alarm || '-P1D'}`, 'END:VALARM', 'END:VEVENT');
  });
  lines.push('END:VCALENDAR');
  download(lines.join('\r\n'), filename, 'text/calendar');
}
function download(text, filename, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------------- events ---------------- */
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action],[data-view]');
  if (!el) return;
  if (el.dataset.view) { view = el.dataset.view; render(); return; }
  const a = el.dataset.action; const p = person();
  if (el.tagName === 'A') e.preventDefault();
  switch (a) {
    case 'add-person': personForm(); break;
    case 'edit-person': if (p) personForm(p); break;
    case 'delete-person': if (p && confirm(`Delete ${p.name} and all of their medications, visits and chat history? This can't be undone.`)) { $('#dlg').close(); S.deletePerson(p.id); } break;
    case 'load-sample':
      if (!S.getState().people.length || confirm('Replace the current data with the sample family (Mom & Dad)?')) { S.loadSample(); interactionCache.clear(); view = 'today'; render(); toast('Sample family loaded'); }
      break;
    case 'add-med': medForm(); break;
    case 'add-med-named': medForm({ name: el.dataset.name }); break;
    case 'edit-med': medForm(p.meds.find((m) => m.id === el.dataset.med)); break;
    case 'delete-med': { const m = p.meds.find((x) => x.id === el.dataset.med); if (confirm(`Remove ${m.name} from ${p.name}'s list?`)) S.deleteMed(p.id, m.id); break; }
    case 'refilled': { const m = p.meds.find((x) => x.id === el.dataset.med); S.markRefilled(p.id, m.id); toast(`${m.name} refill recorded. Next one is tracked from today.`); break; }
    case 'toggle-dose': S.toggleDose(p.id, el.dataset.med, el.dataset.time); break;
    case 'add-visit': visitForm(); break;
    case 'edit-visit': visitForm(p.visits.find((v) => v.id === el.dataset.visit)); break;
    case 'delete-visit': if (confirm('Delete this visit?')) { $('#dlg').close(); S.deleteVisit(p.id, el.dataset.visit); } break;
    case 'prep-visit': {
      const v = p.visits.find((x) => x.id === el.dataset.visit);
      sendQuestion(`Help me prepare for ${SELF ? 'my' : p.name + "'s"} ${v.specialty || ''} visit with ${v.doctor} on ${fmtDate(v.date)} (reason: ${v.reason || 'follow-up'}). Based on ${SELF ? 'my' : p.name + "'s"} medications and conditions, give me a short list of the most important questions to ask.`);
      break;
    }
    case 'print-visit': printVisit(p, p.visits.find((x) => x.id === el.dataset.visit)); break;
    case 'print-meds': printMeds(p); break;
    case 'check-interactions': {
      const box = $('#meds-interactions');
      box.innerHTML = '<div class="card subtle"><span class="spinner"></span> Reading the FDA label for each medication…</div>';
      const meds = p.meds.filter((m) => m.active !== false);
      const res = await checkInteractions(meds);
      box.innerHTML = interactionHTML(res);
      break;
    }
    case 'ics-refills': {
      const ev = p.meds.map((m) => ({ m, r: S.refillInfo(m) })).filter((x) => x.r.refillBy)
        .map(({ m, r }) => ({ date: r.refillBy, title: `Refill ${m.name} for ${p.name}`, desc: `${m.name} ${m.strength || ''} runs out ${r.runOut}. Pharmacy: ${p.pharmacy || ''} ${p.pharmacyPhone || ''}`, alarm: 'PT9H' }));
      if (!ev.length) { toast('No refill dates to add yet'); break; }
      downloadICS(ev, `${p.name}-refills.ics`); toast('Calendar file downloaded. Open it to add the reminders.'); break;
    }
    case 'ics-visits': {
      const ev = p.visits.filter((v) => v.date >= S.todayISO()).map((v) => ({ date: v.date, time: v.time, title: `${p.name}: ${v.specialty || 'Doctor'} (${v.doctor})`, desc: `${v.reason || ''}\nQuestions:\n${v.questions || ''}`, location: v.location }));
      if (!ev.length) { toast('No upcoming visits'); break; }
      downloadICS(ev, `${p.name}-visits.ics`); toast('Calendar file downloaded'); break;
    }
    case 'drug-info': lookupDrug(el.dataset.name); break;
    case 'ask': sendQuestion(el.dataset.q); break;
    case 'speak': speak(el.dataset.text); break;
    case 'stop-speak': speechSynthesis.cancel(); $('#stop-speak').hidden = true; break;
    case 'mic': startListening(); break;
    case 'msg-mic': startListening('msg-input', 'msg-mic', null); break;
    case 'quick-msg': sendMsg('text', el.dataset.text); break;
    case 'refill-request': {
      const m = p.meds.find((x) => x.id === el.dataset.med); const r = S.refillInfo(m);
      sendMsg('refill', `Could you please pick up my ${m.name}${m.strength ? ' ' + m.strength : ''} refill? ${r.daysLeft <= 0 ? "I'm out." : `I have ${r.daysLeft} day${r.daysLeft === 1 ? '' : 's'} left.`}${p.pharmacy ? ` It's at ${p.pharmacy}.` : ''}`);
      toast('Refill request sent ✓'); break;
    }
    case 'help': helpDialog(); break;
    case 'reply-help': sendMsg('text', el.dataset.text); S.ackHelp(p.id); toast('Reply sent'); break;
    case 'ack-help': S.ackHelp(p.id); break;
    case 'reply-refill': sendMsg('text', el.dataset.text); S.markRead(p.id); toast('Reply sent'); break;
    case 'send-help': sendMsg('help', 'I need help. Please call me as soon as you can.'); $('#dlg').close(); toast('Help request sent. Your family has been alerted.'); break;
    case 'connect': connect(); break;
    case 'show-invites': showInvites(); break;
    case 'copy': navigator.clipboard?.writeText(el.dataset.text).then(() => toast('Copied'), () => toast('Select the text and copy it')); break;
    case 'enter-code': enterCode(); break;
    case 'choose-portal': goToPortal(el.dataset.portal); break;
    case 'switch-portal': goToPortal(SELF ? 'care' : 'me'); break;
    case 'choose-again': try { localStorage.removeItem('carekeeper.portal'); } catch (err) { /* ignore */ } location.href = location.pathname; break;
    case 'stop-sharing': if (confirm('Stop sharing on this device? The shared record and messages stay with the rest of your care circle. You can rejoin with the care code.')) { S.setCircle(p.id, null); toast('Sharing stopped on this device'); } break;
    case 'clear-chat': S.clearChat(p?.id || '_none'); break;
    case 'menu': $('#menu').classList.toggle('open'); return;
    case 'export': download(S.exportData(), `carekeeper-backup-${S.todayISO()}.json`, 'application/json'); toast('Backup downloaded'); break;
    case 'import': $('#import-file').click(); break;
    case 'reset': if (confirm('Erase ALL CareKeeper data in this browser? Download a backup first if you need it.')) { S.resetAll(); interactionCache.clear(); toast('All data erased'); } break;
  }
  $('#menu').classList.remove('open');
});

document.addEventListener('submit', (e) => {
  const f = e.target.dataset.form;
  if (f === 'drug-search') { e.preventDefault(); lookupDrug(new FormData(e.target).get('q')); }
  if (f === 'chat') { e.preventDefault(); const i = $('#chat-input'); const q = i.value; i.value = ''; sendQuestion(q); }
  if (f === 'msg') { e.preventDefault(); const i = $('#msg-input'); const q = i.value; i.value = ''; sendMsg('text', q); }
  if (f === 'code') { e.preventDefault(); routeCode(new FormData(e.target).get('code')); }
});

$('#person-select').addEventListener('change', (e) => { S.setActive(e.target.value); drugState = { query: '', loading: false, result: null, error: '' }; });
$('#speak-toggle').addEventListener('change', (e) => { S.setSetting('speak', e.target.checked); if (!e.target.checked) speechSynthesis?.cancel(); });
$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0]; if (!file) return;
  try { S.importData(JSON.parse(await file.text())); interactionCache.clear(); toast('Backup restored'); } catch (err) { alert(err.message); }
  e.target.value = '';
});
document.addEventListener('click', (e) => { if (!e.target.closest('.menu-wrap')) $('#menu').classList.remove('open'); });
if (!SR) $('#mic').title = 'Voice input works in Chrome or Edge';
if ('speechSynthesis' in window) speechSynthesis.getVoices();

S.subscribe(render);
if (sync.enabled()) {
  S.onOp((p, op) => sync.queueOp(p, op));
  sync.onStatus(() => { const d = $('#sync-dot'); if (d) d.className = `sync-dot ${sync.getStatus()}`; });
}
render();
if (PORTAL) {
  const m = location.hash.match(/join=([A-Za-z0-9-]+)/);
  if (m) { history.replaceState(null, '', location.pathname + location.search); joinCircle(m[1]); }
  sync.startPolling(onNewMessages, (p) => toast(`Sharing for ${p.name} was removed.`));
  document.addEventListener('visibilitychange', () => { if (!document.hidden && view === 'messages' && person()) S.markRead(person().id); });
}
