// Common-symptom guide for the FDA-only fallback. For a symptom question it asks a
// few follow-up questions, lists common over-the-counter options, checks them
// against the person's own medicines (rules + FDA label text), and lists warning signs.
// Always framed as general information, not advice from a medical professional.

import { checkInteractions, cleanName } from './drugdata.js?v=202612022042';

const DISCLAIMER = "_I'm not a medical professional. This is general information, not medical advice. Check with a doctor or pharmacist before taking anything new, and always follow the package label._";

// Over-the-counter options (generic names are used for the FDA label check)
const OTC = {
  acetaminophen: { name: 'Acetaminophen (Tylenol)', note: 'Usually the first choice for pain or fever in older adults. Don\'t go over the daily maximum on the label, and watch for acetaminophen hidden in other cold or "PM" products.' },
  ibuprofen: { name: 'Ibuprofen (Advil, Motrin)', note: 'An NSAID. It works well for pain and swelling, but can upset the stomach and affect the kidneys and blood pressure.', nsaid: true },
  naproxen: { name: 'Naproxen (Aleve)', note: 'An NSAID that lasts longer. It has the same cautions as ibuprofen.', nsaid: true },
  diclofenac: { name: 'Diclofenac gel (Voltaren)', note: 'An NSAID you rub on sore joints. Much less reaches the bloodstream than with pills.', nsaid: true, topical: true },
  calcium: { name: 'Antacids such as calcium carbonate (Tums)', note: 'Quick relief for occasional heartburn.' },
  famotidine: { name: 'Famotidine (Pepcid)', note: 'Reduces stomach acid for several hours.' },
  loratadine: { name: 'Loratadine (Claritin) or fexofenadine (Allegra)', note: 'Non-drowsy allergy medicines.' },
  diphenhydramine: { name: 'Diphenhydramine (Benadryl, and "PM" sleep products)', note: 'Usually NOT recommended for adults 65+: it can cause confusion, constipation, and falls.', sedating: true, avoid: true },
  dextromethorphan: { name: 'Dextromethorphan (Delsym, "DM" cough syrups)', note: 'Cough suppressant. Pick a product without a decongestant if blood pressure is a concern.' },
  pseudoephedrine: { name: 'Decongestants (Sudafed, phenylephrine)', note: 'Can raise blood pressure and heart rate.', decongestant: true },
  polyethylene: { name: 'Polyethylene glycol (MiraLAX)', note: 'A gentle laxative that is generally well tolerated.' },
  loperamide: { name: 'Loperamide (Imodium)', note: 'Slows diarrhea. Don\'t use it if there is a fever or blood in the stool.' },
};

const SYMPTOMS = [
  {
    id: 'headache', test: /\b(head ?ache|head (hurts|is hurting|pain)|migraine|my head)\b/i, title: 'Headache',
    ask: ['How long has it lasted, and how bad is it from 1 to 10?', 'Did it come on suddenly, or is it the "worst headache ever"?', 'Any recent fall or bump to the head?', 'Any fever, stiff neck, vision changes, or new confusion?'],
    selfCare: ['Drink a glass of water and have something to eat', 'Rest in a quiet, dark room', 'A cool cloth on the forehead or back of the neck'],
    otc: ['acetaminophen', 'ibuprofen', 'naproxen'],
    redFlags: ['A sudden, severe "worst ever" headache', 'Headache after a fall or head injury (**especially on a blood thinner**)', 'Weakness, numbness, face drooping, trouble speaking, or confusion', 'Fever with a stiff neck'],
  },
  {
    id: 'pain', test: /\b(back|knee|joint|hip|shoulder|neck|muscle|arthritis|leg|foot|hand)s? (pain|hurts|ache|aches|is sore)|\b(sore|achy) (back|knees?|joints?|muscles?)|\barthritis\b/i, title: 'Aches and joint pain',
    ask: ['Where is the pain, and how bad is it from 1 to 10?', 'Did it start after a fall or injury?', 'Is the area swollen, red, or warm?'],
    selfCare: ['Ice for a new injury, heat for stiff joints (15–20 minutes at a time)', 'Gentle movement and stretching', 'Rest the sore area'],
    otc: ['acetaminophen', 'diclofenac', 'ibuprofen'],
    redFlags: ['Pain after a fall, or not able to put weight on the leg', 'A calf that is suddenly swollen, red, or warm', 'Chest, jaw, or left-arm pain (call 911)'],
  },
  {
    id: 'fever', test: /\b(fever|temperature|chills)\b/i, title: 'Fever',
    ask: ['What is the temperature reading?', 'How long has it lasted?', 'Any cough, burning when urinating, or new confusion?'],
    selfCare: ['Drink plenty of fluids', 'Rest and dress in light layers'],
    otc: ['acetaminophen', 'ibuprofen'],
    redFlags: ['Temperature of 103°F (39.4°C) or higher', 'New confusion or unusual sleepiness (older adults can have serious infections with only a mild fever)', 'Trouble breathing or a stiff neck', 'Fever lasting more than 2–3 days'],
  },
  {
    id: 'heartburn', test: /\b(heartburn|acid reflux|reflux|indigestion|upset stomach|stomach ache|stomach hurts)\b/i, title: 'Heartburn or upset stomach',
    ask: ['Is it a burning feeling after meals, or a pressure or tightness in the chest?', 'How often is this happening?', 'Any black stools or vomiting?'],
    selfCare: ['Smaller meals, and don\'t lie down for 2–3 hours after eating', 'Raise the head of the bed', 'Cut back on spicy food, caffeine, and alcohol'],
    otc: ['calcium', 'famotidine'],
    redFlags: ['Chest pressure, or pain spreading to the arm, jaw, or back (call 911, since it could be the heart)', 'Black or bloody stool, or vomiting blood', 'Trouble swallowing or losing weight without trying'],
  },
  {
    id: 'allergy', test: /\b(allerg(y|ies)|runny nose|sneez\w*|itchy eyes|hay fever|stuffy nose|congest\w*)\b/i, title: 'Allergies or stuffy nose',
    ask: ['Is it seasonal, or new?', 'Any fever or thick, colored mucus?', 'Any wheezing or shortness of breath?'],
    selfCare: ['Saline nasal spray or rinse', 'Keep windows closed on high-pollen days'],
    otc: ['loratadine', 'pseudoephedrine', 'diphenhydramine'],
    redFlags: ['Swelling of the face, lips, or tongue, or trouble breathing (call 911)', 'Wheezing or shortness of breath'],
  },
  {
    id: 'cough', test: /\b(cough\w*|sore throat|(a|the) cold|flu)\b/i, title: 'Cough or cold',
    ask: ['How long has it lasted?', 'Any fever, or coughing up colored mucus?', 'Any shortness of breath or chest pain?'],
    selfCare: ['Warm fluids, or a spoonful of honey for the cough', 'Rest, and use a humidifier'],
    otc: ['dextromethorphan', 'acetaminophen', 'pseudoephedrine'],
    redFlags: ['Shortness of breath or chest pain', 'Fever over 101°F lasting more than 2 days', 'A cough lasting more than 3 weeks, or coughing up blood'],
  },
  {
    id: 'sleep', test: /\b(can'?t sleep|cannot sleep|trouble sleeping|insomnia|not sleeping|sleep (problems?|issues?|aid))\b/i, title: 'Trouble sleeping',
    ask: ['Is it trouble falling asleep, or waking up during the night?', 'Is pain, worry, or getting up to urinate keeping you up?', 'Any naps or caffeine late in the day?'],
    selfCare: ['Keep the same bedtime and wake time', 'No caffeine after noon, and limit naps to 30 minutes', 'A dark, cool room with no screens before bed'],
    otc: ['diphenhydramine'],
    redFlags: ['Loud snoring with pauses in breathing', 'Feeling hopeless or very low (call or text 988)'],
    extra: 'Most over-the-counter sleep aids are not a good choice for older adults. Ask the doctor before trying any sleep aid, including melatonin.',
  },
  {
    id: 'constipation', test: /\b(constipat\w*|can'?t poop|haven'?t pooped|no bowel movement)\b/i, title: 'Constipation',
    ask: ['How many days since the last bowel movement?', 'Any belly pain, bloating, or vomiting?', 'Any new medicines lately?'],
    selfCare: ['More water, fruit, vegetables, and whole grains', 'A daily walk'],
    otc: ['polyethylene'],
    redFlags: ['Severe belly pain, vomiting, or not passing gas', 'Blood in the stool'],
  },
  {
    id: 'diarrhea', test: /\b(diarrh\w*|loose stools?|the runs)\b/i, title: 'Diarrhea',
    ask: ['How long has it lasted, and how many times a day?', 'Any fever or blood in the stool?', 'Are you able to keep fluids down?'],
    selfCare: ['Sip water or an oral rehydration drink often', 'Bland foods such as bananas, rice, and toast'],
    otc: ['loperamide'],
    redFlags: ['Blood or black stool, or a high fever', 'Signs of dehydration: dizziness, very little urine, dry mouth', 'Lasting more than 2 days'],
  },
  {
    id: 'dizzy', test: /\b(dizz\w*|lightheaded|light-headed|vertigo|room is spinning)\b/i, title: 'Dizziness',
    ask: ['Does it happen when standing up, or all the time?', 'Has there been a fall?', 'Any new or changed medicines?'],
    selfCare: ['Stand up slowly: sit on the edge of the bed first', 'Drink enough fluids', 'Sit down right away if it starts'],
    otc: [],
    redFlags: ['Fainting, chest pain, or a racing or irregular heartbeat', 'Weakness, numbness, slurred speech, or face drooping (call 911)'],
    extra: 'There\'s no over-the-counter medicine to recommend for dizziness. Blood pressure medicines are a common cause in older adults, so call the doctor before the next dose and ask whether one should be adjusted.',
  },
];

const ANTICOAG = /warfarin|coumadin|jantoven|apixaban|eliquis|rivaroxaban|xarelto|dabigatran|pradaxa|edoxaban|savaysa|clopidogrel|plavix|prasugrel|ticagrelor|brilinta/i;
const BP_KIDNEY = /lisinopril|enalapril|ramipril|benazepril|losartan|valsartan|olmesartan|irbesartan|hydrochlorothiazide|chlorthalidone|furosemide|torsemide|spironolactone/i;
const BP_MED = /lisinopril|enalapril|ramipril|benazepril|losartan|valsartan|olmesartan|irbesartan|amlodipine|metoprolol|atenolol|carvedilol|hydrochlorothiazide|chlorthalidone|furosemide|diltiazem|nifedipine/i;

export function detectSymptom(text) { return SYMPTOMS.find((s) => s.test.test(text)) || null; }

function rulesFor(key, o, person) {
  const meds = (person?.meds || []).filter((m) => m.active !== false);
  const names = meds.map((m) => m.name).join(' ');
  const age = Number(person?.age) || 0;
  const cond = `${person?.conditions || ''}`.toLowerCase();
  const out = [];
  if (o.nsaid && !o.topical) {
    const thinner = meds.find((m) => ANTICOAG.test(m.name));
    if (thinner) out.push(`**Avoid unless the doctor says it's OK:** taking it with ${thinner.name} (a blood thinner) raises the risk of serious bleeding.`);
    const bp = meds.find((m) => BP_KIDNEY.test(m.name));
    if (bp) out.push(`It can weaken ${bp.name} and strain the kidneys.`);
    if (age >= 65) out.push(`At age ${age}, there's a higher risk of stomach bleeding and kidney problems.`);
    if (/kidney|renal|ulcer|heart failure/.test(cond)) out.push('Usually avoided with kidney disease, ulcers, or heart failure.');
  }
  if (o.nsaid && o.topical && meds.some((m) => ANTICOAG.test(m.name))) out.push('Safer than NSAID pills, but still check with the pharmacist because of the blood thinner.');
  if (o.sedating && age >= 65) out.push(`At age ${age}, it can cause confusion and falls.`);
  if (o.decongestant && (BP_MED.test(names) || /blood pressure|hypertension|heart|afib|atrial/.test(cond))) out.push('Not a good fit with high blood pressure or heart conditions.');
  if (key === 'acetaminophen' && /acetaminophen|tylenol|percocet|norco|vicodin/i.test(names)) out.push('Already in one of the current medicines. Don\'t double up.');
  const info = [];
  if (key === 'acetaminophen' && meds.some((m) => /warfarin/i.test(m.name))) info.push('**Usually the better choice with warfarin.** Regular daily use can affect INR, so mention it at the next INR check.');
  return { caution: out, info };
}

/** Build the symptom answer (markdown). */
export async function symptomAnswer(sym, person, self) {
  const who = self || !person ? 'you' : person.name;
  const out = [DISCLAIMER, `### ${sym.title}`];
  const legend = '✓ = fits the current medicines · ⚠️ = caution or avoid';

  // FDA-label check of each option against the person's current medicines
  const meds = (person?.meds || []).filter((m) => m.active !== false);
  let labelHits = [];
  if (meds.length && sym.otc.length) {
    const opts = sym.otc.map((k) => ({ name: k }));
    const res = await checkInteractions([...opts, ...meds]).catch(() => null);
    if (res) labelHits = res.pairs.filter((p) => sym.otc.includes(cleanName(p.a).split(' ')[0]) !== sym.otc.includes(cleanName(p.b).split(' ')[0]));
  }

  out.push(`**To help more, tell me:**\n${sym.ask.map((q) => `- ${q}`).join('\n')}`);
  out.push(`**Things to try first:**\n${sym.selfCare.map((q) => `- ${q}`).join('\n')}`);
  if (sym.otc.length) {
    const lines = sym.otc.map((k) => {
      const o = OTC[k];
      const { caution: warn, info } = rulesFor(k, o, person);
      const hit = labelHits.find((p) => [p.a, p.b].some((n) => cleanName(n).startsWith(k)));
      const fda = hit && !warn.length ? ` The FDA label mentions an interaction with ${[hit.a, hit.b].find((n) => !cleanName(n).startsWith(k))}, so ask the pharmacist.` : '';
      const flag = o.avoid || warn.length || fda ? '⚠️' : '✓';
      return `- ${flag} **${o.name}:** ${o.note}${[...info, ...warn].length ? ' ' + [...info, ...warn].join(' ') : ''}${fda}`;
    });
    out.push(`**Common over-the-counter options${person ? ` (checked against ${who === 'you' ? 'your' : who + "'s"} medicines)` : ''}:** _(${legend})_\n${lines.join('\n')}`);
  }
  if (sym.extra) out.push(sym.extra);
  out.push(`**Get help right away (911) if there is:**\n${sym.redFlags.map((q) => `- ${q}`).join('\n')}`);
  out.push(`If it lasts more than a couple of days or keeps coming back, call ${person?.doctor ? person.doctor : 'the doctor'}${person?.pharmacy ? ` or ask the pharmacist at ${person.pharmacy}` : ''}.`);
  return out.join('\n\n');
}
