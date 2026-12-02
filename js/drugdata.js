// Grounding data: official FDA drug labels (openFDA / DailyMed), FDA adverse-event
// reports (FAERS), FDA recalls, NIH RxNorm spelling help, plus links to WebMD,
// MedlinePlus and PubMed for further reading. All endpoints are free and public.

const FDA = 'https://api.fda.gov/drug';
const RXNAV = 'https://rxnav.nlm.nih.gov/REST';

const cache = new Map();
async function getJSON(url) {
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    const r = await fetch(url);
    if (r.status === 404) return null; // openFDA returns 404 for "no matches"
    if (!r.ok) throw new Error(`Data source error (${r.status})`);
    return r.json();
  })();
  cache.set(url, p);
  try { return await p; } catch (e) { cache.delete(url); throw e; }
}

const SALT_WORDS = /\b(tablets?|capsules?|tabs?|caps?|oral|solution|suspension|injection|er|xr|xl|sr|dr|cr|ec|hcl|hydrochloride|sodium|potassium|calcium|magnesium|besylate|maleate|succinate|tartrate|mesylate|sulfate|extended|release|delayed|chewable)\b/g;

/** "Metformin ER 500 mg tablets" -> "metformin" */
export function cleanName(name = '') {
  return name.toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/\b\d+(\.\d+)?\s*(mg|mcg|g|ml|units?|iu|%)\b/g, ' ')
    .replace(/[^a-z\s-]/g, ' ')
    .replace(SALT_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const join = (v) => (Array.isArray(v) ? v.join(' ') : v || '').replace(/\s+/g, ' ').trim();
// Remove leading section headings like "6 ADVERSE REACTIONS" or "WARNINGS:"
const stripHeading = (s) => s.replace(/^(\d+(\.\d+)*\s+)?[A-Z][A-Z &/,()-]{3,60}(:|\s)(?=\s*[A-Z0-9(])/, '').trim();

function normalizeLabel(r) {
  const o = r.openfda || {};
  const s = (k) => stripHeading(join(r[k]));
  const sections = {
    boxed_warning: s('boxed_warning'),
    indications: s('indications_and_usage') || s('purpose'),
    dosage: s('dosage_and_administration'),
    contraindications: s('contraindications') || s('do_not_use'),
    warnings: s('warnings_and_cautions') || [s('warnings'), s('ask_doctor'), s('stop_use')].filter(Boolean).join(' '),
    adverse_reactions: s('adverse_reactions'),
    drug_interactions: s('drug_interactions') || s('ask_doctor_or_pharmacist'),
    geriatric_use: s('geriatric_use'),
    patient_info: s('information_for_patients') || s('patient_counseling_information'),
    overdosage: s('overdosage'),
  };
  const generic = (o.generic_name || [])[0] || '';
  const brand = (o.brand_name || [])[0] || '';
  const setId = r.set_id || (o.spl_set_id || [])[0] || '';
  return {
    generic: titleCase(generic), brand: titleCase(brand),
    name: titleCase(generic || brand || 'Unknown'),
    brands: [...new Set((o.brand_name || []).map((b) => b.toLowerCase()))],
    generics: [...new Set((o.generic_name || []).map((b) => b.toLowerCase()))],
    rx: (o.product_type || [])[0] === 'HUMAN PRESCRIPTION DRUG',
    manufacturer: (o.manufacturer_name || [])[0] || '',
    pharmClasses: [...new Set([...(o.pharm_class_epc || []), ...(o.pharm_class_moa || [])].map((c) => c.replace(/\s*\[.*?\]\s*/g, '').trim()))],
    setId,
    effectiveTime: r.effective_time || '',
    dailymedUrl: setId ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${setId}` : '',
    sections,
  };
}

function scoreLabel(r, q) {
  const o = r.openfda || {};
  let s = 0;
  const gens = (o.generic_name || []).map((x) => x.toLowerCase());
  if (gens.some((g) => g === q || g.split(/\s+/)[0] === q)) s += 4;
  if ((o.brand_name || []).some((b) => b.toLowerCase() === q)) s += 3;
  if (gens.length && !gens.some((g) => / and |,/.test(g))) s += 2; // single-ingredient product
  if ((o.product_type || [])[0] === 'HUMAN PRESCRIPTION DRUG') s += 2;
  if (r.adverse_reactions) s += 3;
  if (r.drug_interactions) s += 2;
  if (r.geriatric_use) s += 1;
  if (r.boxed_warning) s += 0.5;
  return s;
}

async function searchLabel(q) {
  const t = encodeURIComponent(q);
  const url = `${FDA}/label.json?search=openfda.generic_name:"${t}"+openfda.brand_name:"${t}"+openfda.substance_name:"${t}"&limit=10`;
  const data = await getJSON(url);
  if (!data?.results?.length) return null;
  return data.results.map((r) => [scoreLabel(r, q), r]).sort((a, b) => b[0] - a[0])[0][1];
}

async function spellingSuggestion(q) {
  try {
    const d = await getJSON(`${RXNAV}/spellingsuggestions.json?name=${encodeURIComponent(q)}`);
    return d?.suggestionGroup?.suggestionList?.suggestion?.[0] || null;
  } catch { return null; }
}

/** Find the best FDA label for a medication name. Returns { label, query, correctedFrom } or null. */
export async function getLabel(name) {
  const q = cleanName(name);
  if (!q) return null;
  let r = await searchLabel(q);
  if (!r && q.includes(' ')) r = await searchLabel(q.split(' ')[0]);
  let correctedFrom = null;
  if (!r) {
    const sug = await spellingSuggestion(q);
    if (sug && cleanName(sug) !== q) {
      r = await searchLabel(cleanName(sug));
      if (r) correctedFrom = name;
    }
  }
  return r ? { label: normalizeLabel(r), query: q, correctedFrom } : null;
}

/** Most frequently reported reactions in the FDA Adverse Event Reporting System. */
export async function getReportedReactions(generic, limit = 10) {
  const g = encodeURIComponent(cleanName(generic));
  const d = await getJSON(`${FDA}/event.json?search=patient.drug.openfda.generic_name:"${g}"&count=patient.reaction.reactionmeddrapt.exact&limit=${limit}`).catch(() => null);
  return (d?.results || []).map((x) => ({ term: titleCase(x.term), count: x.count }));
}

/** Recent FDA recall / enforcement reports that mention the drug. */
export async function getRecalls(generic, limit = 5) {
  const g = encodeURIComponent(cleanName(generic));
  const d = await getJSON(`${FDA}/enforcement.json?search=product_description:"${g}"&sort=report_date:desc&limit=${limit}`).catch(() => null);
  return (d?.results || []).map((x) => ({
    date: fmtFdaDate(x.report_date), classification: x.classification, status: x.status,
    reason: x.reason_for_recall, product: x.product_description, firm: x.recalling_firm,
  }));
}

/** Further-reading links for a drug. */
export function drugLinks(name, label) {
  const q = encodeURIComponent(cleanName(label?.generic || name));
  return [
    { title: 'WebMD', url: `https://www.webmd.com/drugs/2/search?type=drugs&query=${q}` },
    { title: 'MedlinePlus (NIH)', url: `https://vsearch.nlm.nih.gov/vivisimo/cgi-bin/query-meta?v%3Aproject=medlineplus&query=${q}` },
    { title: 'DailyMed (FDA label)', url: label?.dailymedUrl || `https://dailymed.nlm.nih.gov/dailymed/search.cfm?labeltype=all&query=${q}` },
    { title: 'PubMed research (older adults)', url: `https://pubmed.ncbi.nlm.nih.gov/?term=${q}+AND+aged&sort=date` },
  ];
}

/* ---------------- Interaction screening ----------------
   For every pair of medications (A, B) we look for B's name, brand names or drug
   class inside A's official FDA "Drug Interactions" / "Warnings" / "Boxed Warning"
   sections. This is a screening aid built on label text, not a replacement for a
   pharmacist's interaction check. */

const CLASS_ALIASES = {
  nsaid: ['nsaid', 'nonsteroidal anti inflammatory', 'non steroidal anti inflammatory'],
  anticoag: ['anticoagulant', 'blood thinner'],
  antiplatelet: ['antiplatelet', 'platelet inhibitor'],
  ace: ['ace inhibitor', 'angiotensin converting enzyme'],
  arb: ['angiotensin receptor blocker', 'angiotensin ii receptor'],
  statin: ['statin', 'hmg coa reductase inhibitor'],
  ssri: ['ssri', 'selective serotonin reuptake inhibitor', 'serotonin reuptake inhibitor'],
  thiazide: ['thiazide', 'diuretic'],
  loop: ['loop diuretic', 'diuretic'],
  ksparing: ['potassium sparing', 'diuretic'],
  ccb: ['calcium channel blocker'],
  alpha: ['alpha blocker', 'alpha adrenergic antagonist', 'alpha1 blocker'],
  cholinesterase: ['cholinesterase inhibitor'],
  ppi: ['proton pump inhibitor'],
  opioid: ['opioid'],
  sulfonylurea: ['sulfonylurea'],
  steroid: ['corticosteroid'],
  betablocker: ['beta blocker', 'beta adrenergic blocking'],
};
const DRUG_CLASSES = {
  ibuprofen: ['nsaid'], naproxen: ['nsaid'], diclofenac: ['nsaid'], celecoxib: ['nsaid'], meloxicam: ['nsaid'], aspirin: ['nsaid', 'antiplatelet'],
  warfarin: ['anticoag'], apixaban: ['anticoag'], rivaroxaban: ['anticoag'], dabigatran: ['anticoag'], clopidogrel: ['antiplatelet'],
  lisinopril: ['ace'], enalapril: ['ace'], ramipril: ['ace'], benazepril: ['ace'],
  losartan: ['arb'], valsartan: ['arb'], olmesartan: ['arb'], irbesartan: ['arb'],
  atorvastatin: ['statin'], simvastatin: ['statin'], rosuvastatin: ['statin'], pravastatin: ['statin'], lovastatin: ['statin'],
  sertraline: ['ssri'], fluoxetine: ['ssri'], citalopram: ['ssri'], escitalopram: ['ssri'], paroxetine: ['ssri'],
  hydrochlorothiazide: ['thiazide'], chlorthalidone: ['thiazide'], furosemide: ['loop'], torsemide: ['loop'], spironolactone: ['ksparing'],
  amlodipine: ['ccb'], diltiazem: ['ccb'], verapamil: ['ccb'], nifedipine: ['ccb'],
  tamsulosin: ['alpha'], doxazosin: ['alpha'], terazosin: ['alpha'],
  donepezil: ['cholinesterase'], rivastigmine: ['cholinesterase'], galantamine: ['cholinesterase'],
  omeprazole: ['ppi'], pantoprazole: ['ppi'], esomeprazole: ['ppi'], lansoprazole: ['ppi'],
  tramadol: ['opioid'], oxycodone: ['opioid'], hydrocodone: ['opioid'], morphine: ['opioid'],
  glipizide: ['sulfonylurea'], glyburide: ['sulfonylurea'], glimepiride: ['sulfonylurea'],
  prednisone: ['steroid'], methylprednisolone: ['steroid'],
  metoprolol: ['betablocker'], atenolol: ['betablocker'], carvedilol: ['betablocker'], propranolol: ['betablocker'],
};

// Normalize text so "Non-steroidal Anti-Inflammatory" matches "nonsteroidal anti inflammatory".
function compact(text) {
  const map = []; let out = '';
  const lower = text.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const c = lower[i];
    if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) { out += c; map.push(i); }
  }
  return { out, map };
}
const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function matchTerms(label, medName = '') {
  const base = cleanName(medName).split(' ')[0];
  const terms = new Set([base, ...label.generics.flatMap((g) => g.split(/ and |, /)), ...label.brands]);
  label.pharmClasses.forEach((c) => terms.add(c.toLowerCase()));
  for (const g of [base, ...label.generics]) {
    (DRUG_CLASSES[cleanName(g).split(' ')[0]] || []).forEach((cls) => CLASS_ALIASES[cls].forEach((a) => terms.add(a)));
  }
  return [...terms].map((t) => t.trim()).filter((t) => squash(t).length >= 4);
}

function snippetAround(text, start, end, pad = 170) {
  let a = Math.max(0, start - pad), b = Math.min(text.length, end + pad);
  // expand to sentence edges when close
  const prevDot = text.lastIndexOf('. ', start);
  if (prevDot === -1 && start < pad + 80) a = 0;
  else if (prevDot !== -1 && prevDot >= a - 80) a = prevDot + 2;
  const nextDot = text.indexOf('. ', end); if (nextDot !== -1 && nextDot <= b + 80) b = nextDot + 1;
  return (a > 0 ? '…' : '') + text.slice(a, b).trim() + (b < text.length ? '…' : '');
}

/** Find a term in label text. Returns { term, snippet } or null. */
export function findMention(text, terms) {
  if (!text) return null;
  const { out, map } = compact(text);
  for (const term of terms) {
    const t = squash(term);
    const i = out.indexOf(t);
    if (i !== -1) {
      const start = map[i], end = map[i + t.length - 1] + 1;
      return { term, snippet: snippetAround(text, start, end) };
    }
  }
  return null;
}

/** Screen a list of meds [{name}] for label-documented interactions. */
export async function checkInteractions(meds) {
  const results = await Promise.all(meds.map((m) => getLabel(m.name).catch(() => null)));
  const findings = []; const missing = [];
  meds.forEach((m, i) => { if (!results[i]) missing.push(m.name); });
  for (let i = 0; i < meds.length; i++) {
    for (let j = 0; j < meds.length; j++) {
      if (i === j || !results[i] || !results[j]) continue;
      const A = results[i].label, B = results[j].label;
      if (A.generic && A.generic === B.generic) continue;
      const terms = matchTerms(B, meds[j].name);
      const sec = [['boxed warning', A.sections.boxed_warning], ['drug interactions', A.sections.drug_interactions], ['warnings', A.sections.warnings]];
      for (const [secName, text] of sec) {
        const hit = findMention(text, terms);
        if (hit) {
          findings.push({ a: meds[i].name, b: meds[j].name, term: hit.term, snippet: hit.snippet, section: secName, source: A.name, url: A.dailymedUrl, serious: secName === 'boxed warning' });
          break;
        }
      }
    }
  }
  // group both directions of the same pair
  const pairs = new Map();
  for (const f of findings) {
    const key = [f.a, f.b].sort().join(' + ');
    if (!pairs.has(key)) pairs.set(key, { pair: key, a: f.a, b: f.b, evidence: [] });
    pairs.get(key).evidence.push(f);
  }
  return { pairs: [...pairs.values()], missing, checked: meds.length };
}

/* ---------------- helpers ---------------- */
export function titleCase(s = '') { return s.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()); }
function fmtFdaDate(d = '') { return d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : d; }

/** Trim text to roughly n characters, ending on a sentence where possible. */
export function trimText(text = '', n = 600) {
  if (text.length <= n) return text;
  const cut = text.slice(0, n);
  const dot = cut.lastIndexOf('. ');
  return (dot > n * 0.5 ? cut.slice(0, dot + 1) : cut) + ' …';
}

/** Compact label excerpt to send to the AI as grounding context. */
export function labelForAI(label) {
  const s = label.sections;
  return {
    drug: label.name, brand: label.brand, prescription: label.rx, drugClass: label.pharmClasses.slice(0, 3),
    source: `FDA drug label (DailyMed), ${label.dailymedUrl}`,
    boxedWarning: trimText(s.boxed_warning, 700),
    usedFor: trimText(s.indications, 400),
    sideEffects: trimText(s.adverse_reactions, 1300),
    interactions: trimText(s.drug_interactions, 1500),
    warnings: trimText(s.warnings, 1000),
    olderAdults: trimText(s.geriatric_use, 700),
    contraindications: trimText(s.contraindications, 400),
  };
}
