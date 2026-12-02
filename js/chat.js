// The "CareKeeper AI" assistant: builds grounded context from FDA data and the
// caregiver's records, sends it to Claude through the Cloudflare Worker proxy, and
// falls back to answering straight from FDA label text if the AI is unreachable.

import { CONFIG } from './config.js?v=202612022042';
import { getLabel, labelForAI, getReportedReactions, checkInteractions, drugLinks, cleanName, trimText } from './drugdata.js?v=202612022042';
import { personSummary, refillInfo, todayISO } from './store.js?v=202612022042';
import { detectSymptom, symptomAnswer } from './symptoms.js?v=202612022042';
import { SELF } from './portal.js?v=202612022042';

const EMERGENCY = /(chest pain|can'?t breathe|cannot breathe|trouble breathing|short(ness)? of breath|overdos|took too many|took too much|double dose|swallowed|unconscious|unresponsive|passed out|faint|stroke|face (is )?droop|slurred|seizure|suicid|kill (my|him|her)self|severe bleeding|bleeding (won'?t|will not) stop|vomiting blood|coughing (up )?blood|black (stool|poop)|anaphyla|throat (is )?(closing|swelling)|swollen (tongue|lips|face))/i;

export function emergencyNotice(text) {
  if (!EMERGENCY.test(text)) return null;
  return '**If this is happening now, call 911.** For a possible overdose or wrong medicine, call **Poison Control at 1-800-222-1222** (24/7, free) or use poisonhelp.org. If someone is thinking about suicide, call or text **988**.';
}

const STOP = new Set('about after again also and any are because been before being between both but can could does doing down during each few for from further had has have having her here hers herself him himself his how into its itself just more most mother father mom dad other our ours over own same she should some such than that the their theirs them then there these they this those through too under until very was were what when where which while who whom why will with would you your yours take taking taken safe side effect effects medicine medication medications pill pills drug drugs okay dose doses daily morning night with without together reaction mix'.split(' '));

/** Which of the person's medications does the question mention? */
export function mentionedMeds(question, person) {
  const q = question.toLowerCase();
  return (person?.meds || []).filter((m) => m.active !== false && cleanName(m.name).split(' ').some((w) => w.length > 3 && q.includes(w)));
}

/** Words that might be drug names not on the list (for the offline fallback). */
function candidateWords(question, known) {
  const knownSet = new Set(known.map((m) => cleanName(m.name).split(' ')[0]));
  return [...new Set(question.toLowerCase().match(/[a-z][a-z-]{3,}/g) || [])].filter((w) => !STOP.has(w) && !knownSet.has(w)).slice(0, 6);
}

// Does the question sound like a health / medication question at all?
const HEALTHY = /\b(medic|medicine|drug|pill|tablet|dose|dosage|side effect|interact|refill|pharmac|prescri|doctor|appointment|visit|symptom|pain|ache|dizz|nause|sick|ill|blood|pressure|sugar|diabet|heart|allerg|rash|sleep|tired|fever|cough|infection|condition|disease|health|safe to take|vitamin|supplement|mg|hurt|head|stomach|chest|breath|fall|swell|bleed|cold|flu|covid|nurse|hospital|treat|cure|feel)\w*/i;

/** True only if the label really is the drug the user named (generic or brand, not a product-name fragment). */
function isExactDrug(label, word) {
  const w = word.toLowerCase();
  const names = [...label.generics, ...label.brands].map((n) => cleanName(n));
  return names.some((n) => n === w || n.split(' ')[0] === w);
}

const WANTS_ALL = /\b(all|every|list|together|combination|combine|interact|interaction|regimen|her meds|his meds|their meds|my meds|her medications|his medications|my medications|my medicines|anything)\b/i;

async function buildContext(question, person) {
  let meds = mentionedMeds(question, person);
  if (person && WANTS_ALL.test(question) && meds.length < 2) {
    meds = person.meds.filter((m) => m.active !== false).slice(0, 8);
  }
  const labels = (await Promise.all(meds.map((m) => getLabel(m.name).catch(() => null)))).filter(Boolean).map((r) => r.label);
  return { meds, labels };
}

/**
 * Ask a question. history = [{role, content}] (previous turns, plain text).
 * Returns { text, sources:[{title,url}], mode:'ai'|'offline', drugs:[names] }
 */
export async function ask(question, person, history = []) {
  const { meds, labels } = await buildContext(question, person);
  const sources = labels.map((l) => ({ title: `FDA label: ${l.name}`, url: l.dailymedUrl })).filter((s) => s.url);
  const drugNames = labels.map((l) => l.name);

  if (CONFIG.AI_ENDPOINT) {
    try {
      const messages = [...history.slice(-10), { role: 'user', content: question }];
      const res = await fetch(CONFIG.AI_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages,
          profile: personSummary(person),
          context: labels.map(labelForAI),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.reply) throw new Error(data.error || `AI service error ${res.status}`);
      const extra = (data.sources || []).filter((s) => !sources.some((x) => x.url === s.url));
      const looked = (data.drugs || []).filter((d) => !drugNames.includes(d));
      return { text: data.reply, sources: [...sources, ...extra], mode: 'ai', drugs: [...drugNames, ...looked] };
    } catch (err) {
      console.warn('AI unavailable, using FDA-only answer:', err);
      const fb = await offlineAnswer(question, person, meds, labels, history);
      fb.text = `_The AI assistant is unreachable right now (${err.message}), so here is what the official FDA data says._\n\n` + fb.text;
      return fb;
    }
  }
  return offlineAnswer(question, person, meds, labels, history);
}

/* ------------- FDA-only fallback (no AI needed) ------------- */
async function offlineAnswer(question, person, meds, labels, history = []) {
  const q = question.toLowerCase();
  const out = []; const sources = labels.map((l) => ({ title: `FDA label: ${l.name}`, url: l.dailymedUrl })).filter((s) => s.url);
  const who = person ? person.name : 'they';

  // Questions about the caregiver's own records
  if (person && /\brefill|run(ning)? out|pharmacy\b/.test(q) && !labels.length) {
    const rows = person.meds.map((m) => [m, refillInfo(m)]).filter(([, r]) => r.status !== 'unknown').sort((a, b) => a[1].daysLeft - b[1].daysLeft);
    out.push(`### Refills for ${who}`);
    rows.forEach(([m, r]) => out.push(`- **${m.name} ${m.strength || ''}**: ${r.daysLeft <= 0 ? 'out of medicine now' : `${r.daysLeft} day${r.daysLeft === 1 ? '' : 's'} left`} (${r.refillBy <= todayISO() ? 'refill today' : `refill by ${new Date(r.refillBy + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`})`));
    if (person.pharmacy) out.push(`\nPharmacy: ${person.pharmacy}${person.pharmacyPhone ? ', ' + person.pharmacyPhone : ''}`);
    return { text: out.join('\n'), sources: [], mode: 'offline', drugs: [] };
  }
  if (person && /\b(appointment|visit|doctor'?s? (appointment|visit)|next visit)\b/.test(q) && !labels.length) {
    const up = person.visits.filter((v) => v.date >= todayISO()).sort((a, b) => a.date.localeCompare(b.date));
    out.push(`### Upcoming visits for ${who}`);
    if (!up.length) out.push('No upcoming visits saved.');
    up.forEach((v) => out.push(`- **${v.date} ${v.time || ''}**: ${v.doctor} (${v.specialty || ''}) for ${v.reason || 'a visit'}`));
    return { text: out.join('\n'), sources: [], mode: 'offline', drugs: [] };
  }

  // Symptom questions ("My head hurts, what should I do?")
  if (!labels.length) {
    const sym = detectSymptom(question);
    if (sym) return { text: await symptomAnswer(sym, person, SELF), sources: [], mode: 'guide', drugs: [] };
    // Answering the follow-up questions from a symptom reply
    const prev = [...history].reverse().find((m) => m.role === 'user');
    const prevSym = prev && detectSymptom(prev.content);
    if (prevSym && !/\?\s*$/.test(question.trim())) {
      return {
        text: `_I'm not a medical professional. This is general information, not medical advice._\n\nThanks for the details. If any of the warning signs I listed apply, **call 911 or the doctor now**. Otherwise, start with the self-care steps and an option marked ✓ above (skip anything marked ⚠️ unless the doctor or pharmacist says it's OK). If it isn't better in a day or two, gets worse, or keeps coming back, call ${person?.doctor || 'the doctor'}. When you call, tell them what you told me plus the current medicine list, which you can print from the Medications tab.`,
        sources: [], mode: 'guide', drugs: [],
      };
    }
  }

  // Unknown drug mentioned? Only accept an FDA label whose drug name IS that word
  // (so "weather" can't match a hand gel whose brand name happens to contain it).
  if (!labels.length) {
    for (const w of candidateWords(question, person?.meds || [])) {
      const r = await getLabel(w).catch(() => null);
      if (r && !r.correctedFrom && isExactDrug(r.label, w)) {
        labels.push(r.label); sources.push({ title: `FDA label: ${r.label.name}`, url: r.label.dailymedUrl }); break;
      }
    }
  }
  if (!labels.length) {
    const text = HEALTHY.test(question)
      ? "I don't know the answer to that from the FDA data I have. I can only look up medicines by name, for example: *\"What are the side effects of metformin?\"* For other health questions, please ask the doctor or pharmacist."
      : "I don't know. I can only help with medicines, side effects, refills and doctor visits. Try asking something like: *\"Which of my medicines need a refill this week?\"*";
    return { text, sources: [], mode: 'offline', drugs: [] };
  }

  const wants = {
    interact: /interact|together|with (her|his|my)|mix|combine|and (her|his)|safe to take/.test(q),
    side: /side effect|reaction|symptom|feel|dizz|nause|tired|rash/.test(q),
    dose: /dose|dosage|how much|how many|how often|missed/.test(q),
    elderly: /old|elder|senior|age|78|80|geriatric/.test(q),
    use: /what is|what's|used for|for what|why/.test(q),
    warn: /warning|danger|risk|safe|avoid/.test(q),
  };

  if (wants.interact && person) {
    const list = [...new Map([...meds, ...person.meds.filter((m) => m.active !== false)].map((m) => [m.name, m])).values()];
    labels.forEach((l) => { if (!list.some((m) => cleanName(m.name).split(' ')[0] === cleanName(l.name).split(' ')[0])) list.push({ name: l.name }); });
    const res = await checkInteractions(list);
    const relevant = res.pairs.filter((p) => labels.some((l) => [p.a, p.b].some((n) => cleanName(n).split(' ')[0] === cleanName(l.name).split(' ')[0])));
    out.push(`### Interaction check (FDA label text)`);
    if (!relevant.length) out.push(`I didn't find the other medications on ${who}'s list named in the FDA label for ${labels.map((l) => l.name).join(', ')}. That does not guarantee it's safe, so please confirm with the pharmacist.`);
    relevant.forEach((p) => {
      out.push(`- **${p.pair}**: the ${p.evidence[0].source} label (${p.evidence[0].section}) says: "${p.evidence[0].snippet}"`);
    });
  }

  for (const l of labels.slice(0, 2)) {
    const s = l.sections;
    out.push(`### ${l.name}${l.brand && l.brand !== l.name ? ` (${l.brand})` : ''}, from the FDA label`);
    if (s.boxed_warning) out.push(`> ⚠️ **Boxed warning:** ${trimText(s.boxed_warning, 350)}`);
    const any = Object.values(wants).some(Boolean);
    if (wants.use || !any) out.push(`**Used for:** ${trimText(s.indications, 300) || 'Not listed.'}`);
    if (wants.side || !any) {
      out.push(`**Side effects:** ${trimText(s.adverse_reactions || s.warnings, 550) || 'Not listed.'}`);
      const rr = await getReportedReactions(l.generic || l.name, 6);
      if (rr.length) out.push(`**Most-reported problems in FDA adverse event reports:** ${rr.map((x) => x.term).join(', ')}. (Reports show what people reported, not proof that the drug caused it.)`);
    }
    if (wants.dose) out.push(`**Dosing (label):** ${trimText(s.dosage, 450) || 'Not listed.'} Always follow the prescription label, and ask the pharmacist about missed doses.`);
    if (wants.elderly || !any) if (s.geriatric_use) out.push(`**Older adults:** ${trimText(s.geriatric_use, 400)}`);
    if (wants.warn) out.push(`**Warnings:** ${trimText(s.warnings, 500) || 'Not listed.'}`);
    if (wants.interact && !person) out.push(`**Interactions:** ${trimText(s.drug_interactions, 500)}`);
  }
  out.push('\n_This is official label information, not personal medical advice. Check with the pharmacist or doctor before changing anything._');
  return { text: out.join('\n\n'), sources, mode: 'offline', drugs: labels.map((l) => l.name) };
}

/** Further-reading links for drugs involved in an answer. */
export function readingLinks(drugNames) {
  const links = [];
  drugNames.slice(0, 3).forEach((d) => drugLinks(d).forEach((l) => {
    if (l.title.startsWith('WebMD') || l.title.startsWith('MedlinePlus')) links.push({ title: `${d} on ${l.title}`, url: l.url });
  }));
  return links;
}

/* ------------- tiny, safe markdown renderer ------------- */
const esc = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function inline(s) {
  return esc(s)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])[_*]([^_*]+)[_*](?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
}
export function md(src = '') {
  const lines = src.replace(/\r/g, '').split('\n');
  let html = ''; let list = null;
  const close = () => { if (list) { html += `</${list}>`; list = null; } };
  for (const raw of lines) {
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) { close(); continue; }
    if ((m = line.match(/^#{1,4}\s+(.*)/))) { close(); html += `<h4>${inline(m[1])}</h4>`; continue; }
    if ((m = line.match(/^\s*[-*•]\s+(.*)/))) { if (list !== 'ul') { close(); html += '<ul>'; list = 'ul'; } html += `<li>${inline(m[1])}</li>`; continue; }
    if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) { if (list !== 'ol') { close(); html += '<ol>'; list = 'ol'; } html += `<li>${inline(m[1])}</li>`; continue; }
    if ((m = line.match(/^>\s?(.*)/))) { close(); html += `<blockquote>${inline(m[1])}</blockquote>`; continue; }
    close(); html += `<p>${inline(line)}</p>`;
  }
  close();
  return html;
}

/** Plain text for speech synthesis. */
export function speakable(src = '') {
  return src.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[#*_>`]/g, '').replace(/https?:\/\/\S+/g, '').replace(/\n+/g, '. ').replace(/\s+/g, ' ').trim();
}
