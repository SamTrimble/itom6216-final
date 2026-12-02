// CareKeeper AI proxy: a Cloudflare Worker (free tier is plenty).
// It keeps the Anthropic API key secret, adds the medical-safety system prompt,
// and lets Claude look up official FDA data (openFDA) with tools.
//
// Settings (Cloudflare dashboard → your worker → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY  (Secret, required)  your key from console.anthropic.com
//   ALLOWED_ORIGINS    (Text, recommended) e.g. https://yourname.github.io
//   MODEL              (Text, optional)    defaults to claude-sonnet-5-5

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
- Start any answer about symptoms or treatment with: "I'm not a medical professional. This is general information, not medical advice."
- For symptom questions (e.g. "My head hurts, what should I do?"): ask 2–4 short follow-up questions (how long, how severe, warning signs), suggest self-care first, then name common over-the-counter options. Check each option against the person's medicines, conditions, allergies and age, and clearly flag ones to avoid (e.g. NSAIDs with blood thinners, diphenhydramine for adults 65+, decongestants with high blood pressure). List the warning signs that mean calling 911 or the doctor.
- Do not diagnose. Never tell anyone to stop, skip, or change the dose of a prescription medicine. For over-the-counter products, say to follow the package label and confirm with a pharmacist.
- If the question describes possible emergency symptoms (chest pain, trouble breathing, stroke signs, fainting, severe bleeding, black or bloody stool or vomit, overdose or a double dose, severe allergic reaction, or thoughts of suicide), start with: call 911 (or Poison Control 1-800-222-1222 for overdoses or wrong medicine; 988 for suicidal thoughts).
- For bleeding-risk, heart-rhythm, blood-sugar, or fall-risk concerns in older adults, recommend calling the prescriber or pharmacist that day.
- Be honest about uncertainty. Never invent label text, studies, statistics, or URLs.
- If you don't know, or the FDA data and your tools don't cover it, say "I don't know" plainly and suggest asking the doctor or pharmacist. Never guess or stretch an unrelated label to fit.
- Only answer health, medication, caregiving, and app-related questions. For anything else (weather, news, sports, etc.) reply only: "I don't know. I can only help with medicines, side effects, refills and doctor visits." `;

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
    if (request.method === 'GET') return json({ ok: true, service: 'CareKeeper AI proxy', model: env.MODEL || DEFAULT_MODEL, keyConfigured: !!env.ANTHROPIC_API_KEY });
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
    if (!okOrigin) return json({ error: 'This site is not allowed to use the AI proxy' }, 403);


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
