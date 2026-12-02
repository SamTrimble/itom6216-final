// CareKeeper AI proxy: a Cloudflare Worker (free tier is plenty).
// It keeps the Anthropic API key secret, adds the medical-safety system prompt,
// and lets Claude look up official FDA data (openFDA) with tools.
//
// Settings (Cloudflare dashboard → your worker → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY  (Secret, required)  your key from console.anthropic.com
//   ALLOWED_ORIGINS    (Text, recommended) e.g. https://yourname.github.io
//   MODEL              (Text, optional)    defaults to claude-sonnet-5-5
// Bindings (Settings → Bindings):
//   DB                 D1 database (needed for the shared caregiver/personal portals + messaging).
//                      Tables are created automatically on first use.

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const FDA = 'https://api.fda.gov/drug';
const MAX_TOOL_ROUNDS = 3;

const SYSTEM = `You are CareKeeper, an assistant for family caregivers who manage medications and doctor visits for an aging parent or relative, and for older adults managing their own medications.
If <care_recipient>.relationship is "self", you are talking with the patient directly: address them as "you", be warm and simple, and suggest involving their caregiver or pharmacist when useful. Otherwise you are talking with a caregiver about the person in <care_recipient>.

How to answer:
- Ground medication facts in the official FDA drug label excerpts provided in <fda_labels>, or look them up with your tools. Name the source in plain words ("the FDA label for warfarin says…"). If the label data doesn't cover something, say so, then give general medical knowledge clearly labeled as general information.
- Use the person's record in <care_recipient> (age, conditions, allergies, medications, refills, visits) to personalize answers. Point out anything relevant on their list, such as interactions, duplicate drugs, allergy conflicts, or risks for older adults (falls, dizziness, kidney function, bleeding, confusion).
- Write for a busy, non-medical caregiver: plain language, short paragraphs or bullets, about 180 words or fewer unless asked for more. Use **bold** for the key point. No tables.
- Answers may be read aloud, so lead with the direct answer in the first sentence.

Safety rules (always follow):
- You do not diagnose, and you never tell anyone to start, stop, skip, or change the dose of a medicine. Say what to ask the doctor or pharmacist instead, and when to call them.
- If the question describes possible emergency symptoms (chest pain, trouble breathing, stroke signs, fainting, severe bleeding, black or bloody stool or vomit, overdose or a double dose, severe allergic reaction, or thoughts of suicide), start with: call 911 (or Poison Control 1-800-222-1222 for overdoses or wrong medicine; 988 for suicidal thoughts).
- For bleeding-risk, heart-rhythm, blood-sugar, or fall-risk concerns in older adults, recommend calling the prescriber or pharmacist that day.
- Be honest about uncertainty. Never invent label text, studies, statistics, or URLs.
- Only answer health, medication, caregiving, and app-related questions. Politely decline anything else.`;

const TOOLS = [
  {
    name: 'lookup_fda_drug_label',
    description: 'Look up the official FDA drug label (openFDA/DailyMed) for a medication by generic or brand name. Returns indications, boxed warning, side effects, interactions, warnings, geriatric use and dosage excerpts. Use this for any drug not already in <fda_labels>.',
    input_schema: { type: 'object', properties: { drug_name: { type: 'string', description: 'Generic or brand name, e.g. "apixaban" or "Eliquis"' } }, required: ['drug_name'] },
  },
  {
    name: 'lookup_reported_side_effects',
    description: 'Get the reactions most often reported to the FDA Adverse Event Reporting System (FAERS) for a drug. Reports do not prove the drug caused the reaction.',
    input_schema: { type: 'object', properties: { drug_name: { type: 'string' } }, required: ['drug_name'] },
  },
];

/* ---------------- FDA lookups ---------------- */
const join = (v) => (Array.isArray(v) ? v.join(' ') : v || '').replace(/\s+/g, ' ').trim();
const trim = (t, n) => (t.length > n ? t.slice(0, n) + ' …' : t);
const clean = (s) => String(s || '').toLowerCase().replace(/\b\d+(\.\d+)?\s*(mg|mcg|g|ml)\b/g, '').replace(/[^a-z\s-]/g, ' ').replace(/\s+/g, ' ').trim();

async function fdaLabel(name) {
  const q = encodeURIComponent(clean(name));
  if (!q) return { error: 'No drug name given' };
  const r = await fetch(`${FDA}/label.json?search=openfda.generic_name:"${q}"+openfda.brand_name:"${q}"+openfda.substance_name:"${q}"&limit=8`);
  if (r.status === 404) return { error: `No FDA label found for "${name}"` };
  if (!r.ok) return { error: `openFDA error ${r.status}` };
  const { results } = await r.json();
  const score = (x) => (x.adverse_reactions ? 3 : 0) + (x.drug_interactions ? 2 : 0) + (x.geriatric_use ? 1 : 0)
    + ((x.openfda?.product_type || [])[0] === 'HUMAN PRESCRIPTION DRUG' ? 2 : 0)
    + ((x.openfda?.generic_name || []).some((g) => / and |,/i.test(g)) ? -2 : 0);
  const best = results.sort((a, b) => score(b) - score(a))[0];
  const o = best.openfda || {};
  const setId = best.set_id || (o.spl_set_id || [])[0];
  return {
    drug: (o.generic_name || o.brand_name || [name])[0],
    brand: (o.brand_name || [])[0],
    source_url: setId ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${setId}` : null,
    boxed_warning: trim(join(best.boxed_warning), 800),
    used_for: trim(join(best.indications_and_usage || best.purpose), 500),
    side_effects: trim(join(best.adverse_reactions), 1500),
    interactions: trim(join(best.drug_interactions || best.ask_doctor_or_pharmacist), 1800),
    warnings: trim(join(best.warnings_and_cautions || best.warnings), 1200),
    older_adults: trim(join(best.geriatric_use), 800),
    dosage: trim(join(best.dosage_and_administration), 700),
  };
}

async function faers(name) {
  const q = encodeURIComponent(clean(name));
  const r = await fetch(`${FDA}/event.json?search=patient.drug.openfda.generic_name:"${q}"&count=patient.reaction.reactionmeddrapt.exact&limit=12`);
  if (!r.ok) return { error: `No adverse event reports found for "${name}"` };
  const { results } = await r.json();
  return { drug: name, note: 'Counts of voluntary reports to FDA FAERS; not proof of causation.', most_reported: results.map((x) => `${x.term.toLowerCase()} (${x.count})`) };
}

/* ---------------- Claude ---------------- */
async function callClaude(env, body) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify(body),
  });
  const data = await r.json();
  if (!r.ok) throw new Error(data?.error?.message || `Anthropic API error ${r.status}`);
  return data;
}

function sanitizeMessages(raw) {
  const out = [];
  for (const m of (Array.isArray(raw) ? raw : []).slice(-12)) {
    if (!m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string' || !m.content.trim()) continue;
    const content = m.content.slice(0, 4000);
    if (out.length && out[out.length - 1].role === m.role) out[out.length - 1].content += '\n\n' + content;
    else out.push({ role: m.role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}


/* ---------------- Care circles: shared records + messaging (Cloudflare D1) ----------------
   A care circle = one person's shared record. Access is by secret invite tokens
   (one role each: "patient" or "caregiver"). Tokens are stored hashed. */

const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newToken = (n = 12) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => ALPH[x % ALPH.length]).join('');
const normToken = (t) => String(t || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 32);
async function hashToken(t) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('carekeeper:' + normToken(t)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const nowISO = () => new Date().toISOString();
const PROFILE_FIELDS = ['name', 'relationship', 'age', 'conditions', 'allergies', 'doctor', 'pharmacy', 'pharmacyPhone', 'notes'];
const MSG_KINDS = ['text', 'refill', 'help'];

let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS circles (id TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, circle_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT)'),
    db.prepare('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, circle_id TEXT NOT NULL, role TEXT, name TEXT, kind TEXT, body TEXT, created_at TEXT)'),
    db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_circle ON messages (circle_id, id)'),
    db.prepare('CREATE TABLE IF NOT EXISTS doses (circle_id TEXT NOT NULL, date TEXT NOT NULL, k TEXT NOT NULL, taken_at TEXT, role TEXT, PRIMARY KEY (circle_id, date, k))'),
  ]);
  schemaReady = true;
}

function cleanData(d) {
  if (!d || typeof d !== 'object') throw new Error('Missing record');
  const out = {};
  for (const k of PROFILE_FIELDS) if (d[k] != null) out[k] = String(d[k]).slice(0, 1000);
  out.meds = Array.isArray(d.meds) ? d.meds.slice(0, 60) : [];
  out.visits = Array.isArray(d.visits) ? d.visits.slice(0, 200) : [];
  return out;
}

function applyOp(d, op) {
  d.meds ||= []; d.visits ||= [];
  const upsert = (arr, item) => {
    if (!item || typeof item.id !== 'string') throw new Error('Item needs an id');
    const i = arr.findIndex((x) => x.id === item.id);
    if (i >= 0) arr[i] = { ...arr[i], ...item }; else arr.push(item);
  };
  switch (op.type) {
    case 'profile': for (const k of PROFILE_FIELDS) if (op.fields && k in op.fields) d[k] = String(op.fields[k] ?? '').slice(0, 1000); break;
    case 'upsertMed': upsert(d.meds, op.med); break;
    case 'deleteMed': d.meds = d.meds.filter((m) => m.id !== op.id); break;
    case 'upsertVisit': upsert(d.visits, op.visit); break;
    case 'deleteVisit': d.visits = d.visits.filter((v) => v.id !== op.id); break;
    default: throw new Error('Unknown change type');
  }
  if (JSON.stringify(d).length > 250000) throw new Error('Record too large');
  return d;
}

async function auth(db, token) {
  const t = normToken(token);
  if (t.length < 10) return null;
  return db.prepare('SELECT circle_id, role FROM tokens WHERE hash = ?').bind(await hashToken(t)).first();
}

async function addMessage(db, circleId, role, name, kind, body) {
  const created = nowISO();
  const r = await db.prepare('INSERT INTO messages (circle_id, role, name, kind, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(circleId, role, String(name || '').slice(0, 60), kind, String(body || '').slice(0, 2000), created).run();
  return { id: r.meta.last_row_id, role, name: String(name || '').slice(0, 60), kind, body: String(body || '').slice(0, 2000), created_at: created };
}

async function handleCircle(action, body, db) {
  await ensureSchema(db);
  const name = String(body.name || '').trim().slice(0, 60);

  if (action === 'create') {
    const role = body.role === 'patient' ? 'patient' : 'caregiver';
    const data = cleanData(body.data);
    const id = newToken(16);
    const invites = { caregiver: newToken(12), patient: newToken(12) };
    const t = nowISO();
    await db.batch([
      db.prepare('INSERT INTO circles (id, data, version, created_at, updated_at) VALUES (?, ?, 1, ?, ?)').bind(id, JSON.stringify(data), t, t),
      db.prepare('INSERT INTO tokens (hash, circle_id, role, created_at) VALUES (?, ?, ?, ?)').bind(await hashToken(invites.caregiver), id, 'caregiver', t),
      db.prepare('INSERT INTO tokens (hash, circle_id, role, created_at) VALUES (?, ?, ?, ?)').bind(await hashToken(invites.patient), id, 'patient', t),
    ]);
    await addMessage(db, id, role, name, 'system', `${name || 'Someone'} started sharing ${data.name ? data.name + "'s" : 'this'} care record.`);
    return { circleId: id, role, token: invites[role], invites, version: 1 };
  }

  const who = await auth(db, body.token);
  if (!who) return { _status: 401, error: 'This care code is not valid (it may have been typed wrong or removed).' };
  const cid = who.circle_id;

  if (action === 'join') {
    const c = await db.prepare('SELECT data, version FROM circles WHERE id = ?').bind(cid).first();
    if (!body.peek && name) await addMessage(db, cid, who.role, name, 'system', `${name} joined as ${who.role === 'patient' ? 'the patient' : 'a caregiver'}.`);
    return { circleId: cid, role: who.role, version: c.version, data: body.peek ? undefined : JSON.parse(c.data) };
  }

  if (action === 'op') {
    const op = body.op || {};
    if (op.type === 'message') {
      const kind = MSG_KINDS.includes(op.kind) ? op.kind : 'text';
      if (!String(op.body || '').trim()) return { _status: 400, error: 'Empty message' };
      return { message: await addMessage(db, cid, who.role, name, kind, op.body) };
    }
    if (op.type === 'dose') {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(op.date || '') || typeof op.k !== 'string') return { _status: 400, error: 'Bad dose' };
      if (op.taken) await db.prepare('INSERT OR REPLACE INTO doses (circle_id, date, k, taken_at, role) VALUES (?, ?, ?, ?, ?)').bind(cid, op.date, op.k.slice(0, 80), nowISO(), who.role).run();
      else await db.prepare('DELETE FROM doses WHERE circle_id = ? AND date = ? AND k = ?').bind(cid, op.date, op.k).run();
      return { ok: true };
    }
    for (let attempt = 0; attempt < 4; attempt++) { // optimistic concurrency
      const c = await db.prepare('SELECT data, version FROM circles WHERE id = ?').bind(cid).first();
      const data = applyOp(JSON.parse(c.data), op);
      const r = await db.prepare('UPDATE circles SET data = ?, version = version + 1, updated_at = ? WHERE id = ? AND version = ?')
        .bind(JSON.stringify(data), nowISO(), cid, c.version).run();
      if (r.meta.changes === 1) return { ok: true, version: c.version + 1 };
    }
    return { _status: 409, error: 'Busy, please try again' };
  }

  if (action === 'poll') {
    const since = Math.max(0, Number(body.sinceId) || 0);
    const weekAgo = new Date(Date.now() - 8 * 86400000).toISOString().slice(0, 10);
    const [c, msgs, doses] = await db.batch([
      db.prepare('SELECT data, version FROM circles WHERE id = ?').bind(cid),
      db.prepare('SELECT id, role, name, kind, body, created_at FROM messages WHERE circle_id = ? AND id > ? ORDER BY id LIMIT 200').bind(cid, since),
      db.prepare('SELECT date, k, taken_at, role FROM doses WHERE circle_id = ? AND date >= ?').bind(cid, weekAgo),
    ]);
    const row = c.results[0];
    return {
      role: who.role, version: row.version,
      data: Number(body.version) === row.version ? undefined : JSON.parse(row.data),
      messages: msgs.results, doses: doses.results,
    };
  }
  return { _status: 404, error: 'Unknown action' };
}

/* ---------------- request handling ---------------- */
const hits = new Map(); // simple per-instance rate limit
function rateLimited(ip, max = 20) {
  const now = Date.now(); const windowMs = 60_000;
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now); hits.set(ip, arr);
  return arr.length > max;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
    const okOrigin = allowed.includes('*') || allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes('*') ? '*' : (okOrigin ? origin : allowed[0]),
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin',
    };
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method === 'GET') return json({ ok: true, service: 'CareKeeper AI proxy', model: env.MODEL || DEFAULT_MODEL, keyConfigured: !!env.ANTHROPIC_API_KEY, sharingDatabase: !!env.DB });
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    if (!okOrigin) return json({ error: 'This site is not allowed to use the AI proxy' }, 403);

    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    const m = path.match(/^\/api\/circle\/(create|join|op|poll)$/);
    if (m) {
      if (!env.DB) return json({ error: 'Sharing is not set up yet: add a D1 database binding named DB to the worker.' }, 501);
      if (rateLimited('c:' + (request.headers.get('CF-Connecting-IP') || 'x'), 240)) return json({ error: 'Too many requests' }, 429);
      let b; try { b = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
      try {
        const out = await handleCircle(m[1], b || {}, env.DB);
        const status = out._status || 200; delete out._status;
        return json(out, status);
      } catch (e) { return json({ error: String(e.message || e) }, 400); }
    }

    if (!env.ANTHROPIC_API_KEY) return json({ error: 'The AI proxy is missing its ANTHROPIC_API_KEY secret' }, 500);
    if (rateLimited(request.headers.get('CF-Connecting-IP') || 'x')) return json({ error: 'Too many questions in a minute. Please wait a moment.' }, 429);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400); }
    const messages = sanitizeMessages(body.messages);
    if (!messages.length) return json({ error: 'No question received' }, 400);

    const profile = JSON.stringify(body.profile || null).slice(0, 8000);
    const context = JSON.stringify(Array.isArray(body.context) ? body.context.slice(0, 8) : []).slice(0, 24000);
    const system = `${SYSTEM}\n\nToday's date: ${new Date().toISOString().slice(0, 10)}\n\n<care_recipient>\n${profile}\n</care_recipient>\n\n<fda_labels>\n${context}\n</fda_labels>`;

    const sources = []; const drugs = [];
    const convo = messages.map((m) => ({ role: m.role, content: m.content }));
    const model = env.MODEL || DEFAULT_MODEL;
    try {
      let data;
      for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
        data = await callClaude(env, {
          model, max_tokens: 1000, system, messages: convo, tools: TOOLS,
          ...(round === MAX_TOOL_ROUNDS ? { tool_choice: { type: 'none' } } : {}),
        });
        if (data.stop_reason !== 'tool_use') break;
        const uses = data.content.filter((c) => c.type === 'tool_use');
        convo.push({ role: 'assistant', content: data.content });
        const results = await Promise.all(uses.map(async (u) => {
          let out;
          try {
            out = u.name === 'lookup_fda_drug_label' ? await fdaLabel(u.input.drug_name)
              : u.name === 'lookup_reported_side_effects' ? await faers(u.input.drug_name)
              : { error: 'Unknown tool' };
          } catch (e) { out = { error: String(e.message || e) }; }
          if (out.source_url && !sources.some((s) => s.url === out.source_url)) {
            const nice = out.drug.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
            sources.push({ title: `FDA label: ${nice}`, url: out.source_url });
            drugs.push(nice);
          }
          return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out).slice(0, 12000) };
        }));
        convo.push({ role: 'user', content: results });
      }
      const reply = data.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n').trim();
      return json({ reply: reply || "Sorry, I couldn't put an answer together. Please try rephrasing.", sources, drugs, model });
    } catch (e) {
      return json({ error: String(e.message || e) }, 502);
    }
  },
};
