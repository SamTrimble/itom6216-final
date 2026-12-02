// CareKeeper data store. Everything lives in this browser (localStorage).
// The Caregiver portal and the My Health portal share ONE store, so a caregiver and
// the person they care for see the same medicines, doses, visits and messages, and
// changes made in one tab appear in the other right away.
import { SELF } from './portal.js?v=202612022039';

const KEY = 'carekeeper.v1';
const SELF_KEY = 'carekeeper.me.person'; // which person the My Health portal is showing on this device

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
  return { version: 1, activeId: null, people: [], doseLog: {}, chat: {}, messages: {}, readBy: { caregiver: {}, patient: {} }, helpAck: {}, myName: '', settings: { speak: false } };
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
/** Re-read the store (another tab changed it). Returns true if anything changed. */
export function reload() {
  const before = JSON.stringify(state);
  state = load();
  if (JSON.stringify(state) === before) return false;
  listeners.forEach((fn) => fn(state));
  return true;
}
export function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  listeners.forEach((fn) => fn(state));
}


/* ---------- people ---------- */
export const findPersonById = (id) => state.people.find((p) => p.id === id);
export function selfId() { try { return localStorage.getItem(SELF_KEY); } catch (e) { return null; } }
export function setSelf(id) { try { if (id) localStorage.setItem(SELF_KEY, id); else localStorage.removeItem(SELF_KEY); } catch (e) { /* ignore */ } listeners.forEach((fn) => fn(state)); }
export function activePerson() {
  if (SELF) return state.people.find((p) => p.id === selfId()) || null;
  return state.people.find((p) => p.id === state.activeId) || state.people[0] || null;
}
export function setActive(id) { state.activeId = id; save(); }

export function upsertPerson(p) {
  const existing = state.people.find((x) => x.id === p.id);
  if (existing) {
    Object.assign(existing, p);
  } else {
    const person = { id: uid(), meds: [], visits: [], ...p };
    state.people.push(person);
    if (SELF) setSelf(person.id); else state.activeId = person.id;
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
  save();
}
export function deleteMed(personId, medId) {
  const p = findPerson(personId); if (!p) return;
  p.meds = p.meds.filter((m) => m.id !== medId);
  save();
}
export function markRefilled(personId, medId) {
  const p = findPerson(personId); const m = p?.meds.find((x) => x.id === medId);
  if (!m) return;
  m.lastFilled = todayISO();
  if (m.refillsLeft !== '' && m.refillsLeft != null && Number(m.refillsLeft) > 0) m.refillsLeft = Number(m.refillsLeft) - 1;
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
  // keep only the last 60 days of history
  Object.keys(log).filter((d) => daysBetween(d, todayISO()) > 60).forEach((d) => delete log[d]);
  save();
}

/* ---------- visits ---------- */
export function upsertVisit(personId, visit) {
  const p = findPerson(personId); if (!p) return;
  let v = p.visits.find((x) => x.id === visit.id);
  if (v) Object.assign(v, visit); else { v = { id: uid(), ...visit }; p.visits.push(v); }
  save();
}
export function deleteVisit(personId, visitId) {
  const p = findPerson(personId); if (!p) return;
  p.visits = p.visits.filter((v) => v.id !== visitId);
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

/* ---------- messages between the caregiver and the person ----------
   One conversation per person. role is 'caregiver' or 'patient'; kind is
   'text', 'refill' (refill request) or 'help' (help alert). */
export const messagesFor = (pid) => (state.messages[pid] ||= []);
export function sendMessage(pid, role, name, kind, body) {
  body = String(body || '').trim(); if (!body) return null;
  const now = new Date().toISOString();
  const m = { id: uid(), role, name: String(name || '').slice(0, 60), kind: kind || 'text', body: body.slice(0, 2000), created_at: now };
  const arr = messagesFor(pid);
  arr.push(m);
  if (arr.length > 300) arr.splice(0, arr.length - 300);
  save();
  return m;
}
const readMap = (role) => ((state.readBy ||= { caregiver: {}, patient: {} })[role] ||= {});
export function unreadFor(pid, myRole) {
  const since = readMap(myRole)[pid] || '';
  return messagesFor(pid).filter((m) => m.role !== myRole && m.created_at > since);
}
export function markRead(pid, myRole) {
  const msgs = messagesFor(pid); const last = msgs.length ? msgs[msgs.length - 1].created_at : '';
  if (last && (readMap(myRole)[pid] || '') < last) { readMap(myRole)[pid] = last; save(); }
}
/** Help alerts from the person that the caregiver hasn't answered or dismissed (last 24 h). */
export function openHelp(pid) {
  const ack = state.helpAck?.[pid] || '';
  return messagesFor(pid).filter((m) => m.kind === 'help' && m.role === 'patient' && m.created_at > ack && Date.now() - new Date(m.created_at) < 86400000);
}
export function ackHelp(pid) { state.helpAck = { ...(state.helpAck || {}), [pid]: new Date().toISOString() }; save(); }
/** Name the person sees for their caregiver ("Ask Kevin to pick it up"). */
export function caregiverName(pid) {
  const m = [...messagesFor(pid)].reverse().find((x) => x.role === 'caregiver' && x.name);
  return m?.name || state.myName || '';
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
  state = { ...blank(), people: [mom, dad], activeId: mom.id, myName: 'Kevin' };
  const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
  state.messages[mom.id] = [
    { id: uid(), role: 'caregiver', name: 'Kevin', kind: 'text', body: "Hi Mom! I set up CareKeeper so we can keep track of your medicines together. Check them off here when you take them.", created_at: ago(26) },
    { id: uid(), role: 'patient', name: 'Margaret', kind: 'text', body: 'Thank you sweetheart. I took my morning pills ✓', created_at: ago(25) },
  ];
  state.messages[dad.id] = [
    { id: uid(), role: 'caregiver', name: 'Kevin', kind: 'text', body: 'Hi Dad, your memory clinic visit is next week. I will drive you.', created_at: ago(30) },
  ];
  state.readBy = { caregiver: { [mom.id]: ago(1), [dad.id]: ago(1) }, patient: { [mom.id]: ago(1), [dad.id]: ago(1) } };
  if (SELF) setSelf(mom.id);
  // pre-check this morning's doses so the demo looks lived-in
  state.doseLog[mom.id] = { [t]: { [mom.meds[0].id + '@08:00']: new Date().toISOString(), [mom.meds[1].id + '@08:00']: new Date().toISOString() } };
  save();
}

/** Compact summary of a person for the AI (no doses log, no chat). */
export function personSummary(p, today = todayISO()) {
  if (!p) return null;
  return {
    name: p.name, relationship: SELF ? "self" : p.relationship, age: p.age,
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
