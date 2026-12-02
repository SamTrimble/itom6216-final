// CareKeeper data store. Records live in the user's own browser (localStorage).
// A person's record is only sent to the CareKeeper server if the user chooses to
// connect it to a care circle (shared between the caregiver and personal portals).
import { SELF } from './portal.js';

const KEY = SELF ? 'carekeeper.me.v1' : 'carekeeper.v1';

export const uid = () =>
  Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);

export function todayISO(d = new Date()) {
  const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return z.toISOString().slice(0, 10);
}
export function addDays(iso, n) {
  const d = new Date(iso + 'T12:00:00');
  d.setDate(d.getDate() + n);
  return todayISO(d);
}
export function daysBetween(a, b) {
  return Math.round((new Date(b + 'T12:00:00') - new Date(a + 'T12:00:00')) / 86400000);
}

function blank() {
  return { version: 1, activeId: null, people: [], doseLog: {}, chat: {}, messages: {}, lastRead: {}, myName: '', settings: { speak: false } };
}

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...blank(), ...JSON.parse(raw) };
  } catch (e) { /* private mode or node */ }
  return blank();
}

let state = load();
const listeners = new Set();

export const getState = () => state;
export function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  listeners.forEach((fn) => fn(state));
}

/* ---------- sync hook: changes to a connected person are also sent to the server ---------- */
let opHook = null;
export function onOp(fn) { opHook = fn; }
function emitOp(personId, op) {
  const p = state.people.find((x) => x.id === personId);
  if (p?.circle && opHook) opHook(p, op);
}
const PROFILE_FIELDS = ['name', 'relationship', 'age', 'conditions', 'allergies', 'doctor', 'pharmacy', 'pharmacyPhone', 'notes'];

/* ---------- people ---------- */
export const findPersonById = (id) => state.people.find((p) => p.id === id);
export function activePerson() {
  return state.people.find((p) => p.id === state.activeId) || state.people[0] || null;
}
export function setActive(id) { state.activeId = id; save(); }

export function upsertPerson(p) {
  const existing = state.people.find((x) => x.id === p.id);
  if (existing) {
    Object.assign(existing, p);
    const fields = {}; PROFILE_FIELDS.forEach((k) => { if (k in p) fields[k] = p[k]; });
    emitOp(existing.id, { type: 'profile', fields });
  } else {
    const person = { id: uid(), meds: [], visits: [], ...p };
    state.people.push(person);
    state.activeId = person.id;
  }
  save();
}
export function deletePerson(id) {
  state.people = state.people.filter((p) => p.id !== id);
  delete state.doseLog[id];
  delete state.chat[id];
  delete state.messages[id];
  if (state.activeId === id) state.activeId = state.people[0]?.id || null;
  save();
}

/* ---------- medications ---------- */
export const FREQUENCIES = {
  'Once daily (morning)': ['08:00'],
  'Once daily (evening)': ['18:00'],
  'At bedtime': ['21:00'],
  'Twice daily': ['08:00', '20:00'],
  'Three times daily': ['08:00', '14:00', '20:00'],
  'Four times daily': ['08:00', '12:00', '16:00', '20:00'],
  'As needed': [],
  'Weekly': [],
};

function findPerson(personId) { return state.people.find((p) => p.id === personId); }

export function upsertMed(personId, med) {
  const p = findPerson(personId); if (!p) return;
  let m = p.meds.find((x) => x.id === med.id);
  if (m) Object.assign(m, med);
  else { m = { id: uid(), active: true, ...med }; p.meds.push(m); }
  emitOp(personId, { type: 'upsertMed', med: { ...m } });
  save();
}
export function deleteMed(personId, medId) {
  const p = findPerson(personId); if (!p) return;
  p.meds = p.meds.filter((m) => m.id !== medId);
  emitOp(personId, { type: 'deleteMed', id: medId });
  save();
}
export function markRefilled(personId, medId) {
  const p = findPerson(personId); const m = p?.meds.find((x) => x.id === medId);
  if (!m) return;
  m.lastFilled = todayISO();
  if (m.refillsLeft !== '' && m.refillsLeft != null && Number(m.refillsLeft) > 0) m.refillsLeft = Number(m.refillsLeft) - 1;
  emitOp(personId, { type: 'upsertMed', med: { ...m } });
  save();
}

/** When will this prescription run out, and how urgent is the refill? */
export function refillInfo(med, today = todayISO()) {
  const supply = Number(med.daysSupply);
  if (!med.lastFilled || !supply) return { status: 'unknown', daysLeft: null, runOut: null, refillBy: null };
  const runOut = addDays(med.lastFilled, supply);
  const refillBy = addDays(runOut, -3); // pharmacies usually need a couple of days
  const daysLeft = daysBetween(today, runOut);
  let status = 'ok';
  if (daysLeft <= 3) status = 'due';
  else if (daysLeft <= 7) status = 'soon';
  return { status, daysLeft, runOut, refillBy };
}

/* ---------- doses ---------- */
export function isDoseTaken(personId, medId, time, date = todayISO()) {
  return !!state.doseLog[personId]?.[date]?.[medId + '@' + time];
}
export function toggleDose(personId, medId, time, date = todayISO()) {
  const log = (state.doseLog[personId] ||= {});
  const day = (log[date] ||= {});
  const k = medId + '@' + time;
  if (day[k]) delete day[k]; else day[k] = new Date().toISOString();
  emitOp(personId, { type: 'dose', date, k, taken: !!day[k] });
  // keep only the last 60 days of history
  Object.keys(log).filter((d) => daysBetween(d, todayISO()) > 60).forEach((d) => delete log[d]);
  save();
}

/* ---------- visits ---------- */
export function upsertVisit(personId, visit) {
  const p = findPerson(personId); if (!p) return;
  let v = p.visits.find((x) => x.id === visit.id);
  if (v) Object.assign(v, visit); else { v = { id: uid(), ...visit }; p.visits.push(v); }
  emitOp(personId, { type: 'upsertVisit', visit: { ...v } });
  save();
}
export function deleteVisit(personId, visitId) {
  const p = findPerson(personId); if (!p) return;
  p.visits = p.visits.filter((v) => v.id !== visitId);
  emitOp(personId, { type: 'deleteVisit', id: visitId });
  save();
}

/* ---------- chat history ---------- */
export function chatFor(personId) { return (state.chat[personId] ||= []); }
export function pushChat(personId, msg) {
  const c = chatFor(personId);
  c.push(msg);
  if (c.length > 30) c.splice(0, c.length - 30);
  save();
}
export function clearChat(personId) { state.chat[personId] = []; save(); }

export function setSetting(k, v) { state.settings[k] = v; save(); }
export function setMyName(n) { state.myName = String(n || '').trim().slice(0, 60); save(); }

/* ---------- care circles & messages ---------- */
export function setCircle(personId, circle) {
  const p = findPersonById(personId); if (!p) return;
  if (circle) p.circle = { lastMsgId: 0, ...circle }; else delete p.circle;
  save();
}
/** Add a person who arrived through an invite (or replace the self record in My Health). */
export function addSharedPerson(data, circle, { replaceAll = false } = {}) {
  const person = { ...data, id: uid(), meds: data.meds || [], visits: data.visits || [], circle: { lastMsgId: 0, ...circle } };
  if (replaceAll) { state.people = [person]; state.doseLog = {}; state.messages = {}; state.chat = {}; }
  else state.people.push(person);
  state.activeId = person.id;
  save();
  return person;
}
export const messagesFor = (pid) => (state.messages[pid] ||= []);
export function ackHelp(pid) {
  const msgs = messagesFor(pid);
  state.ackHelp = { ...(state.ackHelp || {}), [pid]: msgs.length ? msgs[msgs.length - 1].id : 0 };
  save();
}
/** Help requests from the other side that nobody on this device has responded to yet (last 24 h). */
export function openHelp(pid, myRole) {
  const ack = state.ackHelp?.[pid] || 0;
  return messagesFor(pid).filter((m) => m.kind === 'help' && m.role !== myRole && m.id > ack && Date.now() - new Date(m.created_at) < 86400000);
}
export function unreadFor(pid, myRole, myName) {
  const last = state.lastRead[pid] || 0;
  return messagesFor(pid).filter((m) => m.id > last && m.kind !== 'system' && !(m.role === myRole && m.name === myName));
}
export function markRead(pid) {
  const msgs = messagesFor(pid); const max = msgs.length ? msgs[msgs.length - 1].id : 0;
  if ((state.lastRead[pid] || 0) < max) { state.lastRead[pid] = max; save(); }
}
/** Name of the most recent other-side member of the circle (for "Ask Kevin to pick it up"). */
export function otherName(pid, myRole) {
  const want = myRole === 'patient' ? 'caregiver' : 'patient';
  const m = [...messagesFor(pid)].reverse().find((x) => x.role === want && x.name);
  return m?.name || '';
}

/**
 * Merge what the server sent. data/doses are skipped while local changes are still
 * being sent (the caller passes null), so nothing typed locally is overwritten.
 * Returns the newly-arrived messages.
 */
export function applyRemote(pid, { data, version, doses, messages }) {
  const p = findPersonById(pid); if (!p?.circle) return [];
  const before = JSON.stringify([p, state.doseLog[pid] || {}]);
  if (data && version !== p.circle.version) {
    const keep = { id: p.id, circle: p.circle };
    Object.keys(p).forEach((k) => delete p[k]);
    Object.assign(p, { meds: [], visits: [] }, data, keep);
    p.circle.version = version;
  }
  if (doses) {
    const log = (state.doseLog[pid] ||= {});
    const fresh = {};
    doses.forEach((d) => { (fresh[d.date] ||= {})[d.k] = d.taken_at; });
    for (let i = 0; i <= 7; i++) { const day = addDays(todayISO(), -i); log[day] = fresh[day] || {}; }
  }
  let added = [];
  if (messages?.length) {
    const arr = messagesFor(pid); const ids = new Set(arr.map((m) => m.id));
    added = messages.filter((m) => !ids.has(m.id));
    arr.push(...added); arr.sort((a, b) => a.id - b.id);
    if (arr.length > 300) arr.splice(0, arr.length - 300);
    p.circle.lastMsgId = Math.max(p.circle.lastMsgId || 0, ...arr.map((m) => m.id));
  }
  if (added.length || before !== JSON.stringify([p, state.doseLog[pid] || {}])) save();
  return added;
}

/* ---------- import / export / demo ---------- */
export function exportData() { return JSON.stringify(state, null, 2); }
export function importData(obj) {
  if (!obj || !Array.isArray(obj.people)) throw new Error('This file is not a CareKeeper backup.');
  state = { ...blank(), ...obj };
  save();
}
export function resetAll() { state = blank(); save(); }

export function loadSample() {
  const t = todayISO();
  const mom = {
    id: uid(), name: 'Margaret', relationship: 'Mom', age: 78,
    conditions: 'Type 2 diabetes, high blood pressure, atrial fibrillation, knee osteoarthritis',
    allergies: 'Penicillin (rash)', doctor: 'Dr. Lisa Nguyen (primary care)',
    pharmacy: 'CVS on Main St', pharmacyPhone: '(555) 210-4477',
    notes: 'Lives alone. I fill her weekly pill organizer on Sundays.',
    meds: [
      { id: uid(), active: true, name: 'Metformin', strength: '500 mg', frequency: 'Twice daily', times: ['08:00', '20:00'], purpose: 'Diabetes', prescriber: 'Dr. Nguyen', instructions: 'Take with breakfast and dinner', lastFilled: addDays(t, -26), daysSupply: 30, refillsLeft: 3 },
      { id: uid(), active: true, name: 'Lisinopril', strength: '10 mg', frequency: 'Once daily (morning)', times: ['08:00'], purpose: 'Blood pressure', prescriber: 'Dr. Nguyen', instructions: '', lastFilled: addDays(t, -12), daysSupply: 90, refillsLeft: 1 },
      { id: uid(), active: true, name: 'Warfarin', strength: '5 mg', frequency: 'Once daily (evening)', times: ['18:00'], purpose: 'Blood thinner (AFib)', prescriber: 'Dr. Patel (cardiology)', instructions: 'Same time every evening. INR checks monthly.', lastFilled: addDays(t, -29), daysSupply: 30, refillsLeft: 5 },
      { id: uid(), active: true, name: 'Atorvastatin', strength: '20 mg', frequency: 'At bedtime', times: ['21:00'], purpose: 'Cholesterol', prescriber: 'Dr. Nguyen', instructions: '', lastFilled: addDays(t, -41), daysSupply: 90, refillsLeft: 2 },
      { id: uid(), active: true, name: 'Ibuprofen', strength: '200 mg', frequency: 'As needed', times: [], purpose: 'Knee pain (over the counter)', prescriber: 'Self / OTC', instructions: 'She takes this on her own for knee pain', lastFilled: '', daysSupply: '', refillsLeft: '' },
    ],
    visits: [
      { id: uid(), date: addDays(t, 3), time: '10:30', doctor: 'Dr. Raj Patel', specialty: 'Cardiology', location: 'Heart Center, Suite 210', reason: 'INR check and AFib follow-up', questions: 'Is her warfarin dose still right?\nIs it OK that she takes ibuprofen for her knee?', notes: '' },
      { id: uid(), date: addDays(t, 17), time: '14:00', doctor: 'Dr. Lisa Nguyen', specialty: 'Primary care', location: 'Westside Family Medicine', reason: '3-month diabetes check (A1C)', questions: 'Ask about a flu shot.', notes: '' },
      { id: uid(), date: addDays(t, -21), time: '09:00', doctor: 'Dr. Lisa Nguyen', specialty: 'Primary care', location: 'Westside Family Medicine', reason: 'Blood pressure follow-up', questions: '', notes: 'BP 138/82. Kept lisinopril at 10 mg. Recheck labs in 3 months.' },
    ],
  };
  const dad = {
    id: uid(), name: 'Robert', relationship: 'Dad', age: 81,
    conditions: 'High blood pressure, enlarged prostate (BPH), early memory loss',
    allergies: 'None known', doctor: 'Dr. Lisa Nguyen (primary care)',
    pharmacy: 'Walgreens on 5th Ave', pharmacyPhone: '(555) 388-9012', notes: '',
    meds: [
      { id: uid(), active: true, name: 'Amlodipine', strength: '5 mg', frequency: 'Once daily (morning)', times: ['08:00'], purpose: 'Blood pressure', prescriber: 'Dr. Nguyen', instructions: '', lastFilled: addDays(t, -50), daysSupply: 90, refillsLeft: 2 },
      { id: uid(), active: true, name: 'Tamsulosin', strength: '0.4 mg', frequency: 'Once daily (evening)', times: ['18:00'], purpose: 'Prostate (BPH)', prescriber: 'Dr. Kim (urology)', instructions: '30 minutes after dinner', lastFilled: addDays(t, -24), daysSupply: 30, refillsLeft: 4 },
      { id: uid(), active: true, name: 'Donepezil', strength: '10 mg', frequency: 'At bedtime', times: ['21:00'], purpose: 'Memory', prescriber: 'Dr. Alvarez (neurology)', instructions: '', lastFilled: addDays(t, -15), daysSupply: 30, refillsLeft: 6 },
    ],
    visits: [
      { id: uid(), date: addDays(t, 9), time: '11:00', doctor: 'Dr. Maria Alvarez', specialty: 'Neurology', location: 'Memory Clinic', reason: 'Memory follow-up', questions: 'He seems dizzy when he stands up. Is that from his medications?', notes: '' },
    ],
  };
  if (SELF) mom.relationship = 'self';
  state = { ...blank(), people: SELF ? [mom] : [mom, dad], activeId: mom.id, myName: SELF ? 'Margaret' : 'Kevin' };
  // pre-check this morning's doses so the demo looks lived-in
  state.doseLog[mom.id] = { [t]: { [mom.meds[0].id + '@08:00']: new Date().toISOString(), [mom.meds[1].id + '@08:00']: new Date().toISOString() } };
  save();
}

/** Compact summary of a person for the AI (no doses log, no chat). */
export function personSummary(p, today = todayISO()) {
  if (!p) return null;
  return {
    name: p.name, relationship: p.relationship, age: p.age,
    conditions: p.conditions, allergies: p.allergies, primaryDoctor: p.doctor, pharmacy: p.pharmacy,
    today,
    medications: p.meds.filter((m) => m.active !== false).map((m) => {
      const r = refillInfo(m, today);
      return {
        name: m.name, strength: m.strength, schedule: m.frequency, times: m.times, purpose: m.purpose,
        instructions: m.instructions, prescriber: m.prescriber,
        refill: r.status === 'unknown' ? 'not tracked' : `${r.daysLeft} days of supply left; refill by ${r.refillBy}${r.refillBy <= today ? ' (overdue: refill now)' : ''}; refills remaining: ${m.refillsLeft ?? '?'}`,
      };
    }),
    upcomingVisits: p.visits.filter((v) => v.date >= today).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 5)
      .map((v) => ({ date: v.date, time: v.time, doctor: v.doctor, specialty: v.specialty, reason: v.reason, questions: v.questions })),
    recentVisitNotes: p.visits.filter((v) => v.date < today && v.notes).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 3)
      .map((v) => ({ date: v.date, doctor: v.doctor, notes: v.notes })),
  };
}
