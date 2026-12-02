// Care-circle sync: shares one person's record between the Caregiver portal and the
// My Health portal, and carries messages between them, through the CareKeeper
// Cloudflare Worker (same URL as the AI endpoint) backed by a D1 database.

import { CONFIG } from './config.js';
import * as S from './store.js';

const base = () => (CONFIG.AI_ENDPOINT || '').replace(/\/+$/, '');
export const enabled = () => !!CONFIG.AI_ENDPOINT;
export const formatCode = (t = '') => t.toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/(.{4})(?=.)/g, '$1-');

async function api(action, body) {
  const r = await fetch(`${base()}/api/circle/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(d.error || `Server error ${r.status}`); e.status = r.status; throw e; }
  return d;
}

/** The part of a person's record that is shared (no local ids or tokens). */
export function shareable(p) {
  const { id, circle, ...data } = p;
  return data;
}

let statusFn = () => {};
export function onStatus(fn) { statusFn = fn; }
let status = 'idle';
function setStatus(s) { if (s !== status) { status = s; statusFn(s); } }
export const getStatus = () => status;

/** Start sharing a person: creates the circle and returns invite tokens. */
export async function createCircle(p, role) {
  const d = await api('create', { data: shareable(p), role, name: S.getState().myName });
  S.setCircle(p.id, { id: d.circleId, token: d.token, role, version: d.version, invites: d.invites });
  // share doses already checked off this week, so both portals start from the same picture
  Object.entries(S.getState().doseLog[p.id] || {}).forEach(([date, day]) => {
    if (date >= S.addDays(S.todayISO(), -7)) Object.keys(day).forEach((k) => queueOp(p, { type: 'dose', date, k, taken: true }));
  });
  setStatus('ok');
  pollOne(p.id).catch(() => {});
  return d;
}

/** Check which portal a code belongs to, without announcing anything. */
export const peek = (token) => api('join', { token, peek: true });
export const join = (token) => api('join', { token, name: S.getState().myName });

/* ---- outgoing changes: queued per person, sent in order, retried if offline ---- */
const queues = new Map();
const flushing = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const pending = (pid) => (queues.get(pid) || []).length > 0;

export function queueOp(p, op) {
  if (!queues.has(p.id)) queues.set(p.id, []);
  queues.get(p.id).push(op);
  flush(p.id);
}

async function flush(pid) {
  if (flushing.has(pid)) return;
  flushing.add(pid);
  try {
    const q = queues.get(pid) || [];
    while (q.length) {
      const p = S.findPersonById(pid);
      if (!p?.circle) { q.length = 0; break; }
      try {
        const res = await api('op', { token: p.circle.token, op: q[0], name: S.getState().myName });
        q.shift();
        setStatus('ok');
        if (res.message) S.applyRemote(pid, { messages: [res.message] });
        if (res.version && res.version === (p.circle.version || 0) + 1) p.circle.version = res.version;
      } catch (e) {
        if (e.status === 401) { q.length = 0; S.setCircle(pid, null); break; }
        if (e.status && e.status < 500 && e.status !== 409 && e.status !== 429) { q.shift(); continue; } // bad change: drop it
        setStatus('offline');
        await sleep(3000);
      }
    }
  } finally { flushing.delete(pid); }
}

export function sendMessage(p, kind, body) { queueOp(p, { type: 'message', kind, body }); }

/* ---- incoming changes: poll every few seconds while the tab is open ---- */
export async function pollOne(pid) {
  const p = S.findPersonById(pid);
  if (!p?.circle) return [];
  const busy = pending(pid);
  const res = await api('poll', { token: p.circle.token, sinceId: p.circle.lastMsgId || 0, version: busy ? -1 : p.circle.version });
  return S.applyRemote(pid, { data: busy ? null : res.data, version: res.version, doses: busy ? null : res.doses, messages: res.messages });
}

let timer = null; let running = false;
export function startPolling(onNewMessages, onRevoked) {
  if (!enabled()) return;
  const tick = async () => {
    if (running) return;
    running = true; clearTimeout(timer);
    for (const p of S.getState().people.filter((x) => x.circle)) {
      try {
        const added = await pollOne(p.id);
        setStatus('ok');
        if (added.length) onNewMessages(p, added);
      } catch (e) {
        if (e.status === 401) { S.setCircle(p.id, null); onRevoked(p); } else setStatus('offline');
      }
    }
    running = false;
    timer = setTimeout(tick, document.hidden ? 20000 : 4000);
  };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  tick();
}
