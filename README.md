# CareKeeper: medication & care tracker for family caregivers

**Who it's for:** adults caring for an aging parent who takes several medications. They're juggling refills, pharmacies, specialists and appointments, often for two parents at once and often from a distance.

**The problem:** On average, older adults take several prescriptions from several doctors. Caregivers keep this information in their heads, on sticky notes and across pharmacy apps. They can't easily tell whether a new over-the-counter pill is safe with everything else, and they show up to appointments without a current med list or their questions.

**Two portals that share the same records (no login, no codes):**
- **Caregiver portal:** for the adult child or relative. Manage one or more loved ones. The **Messages** tab lists everyone you care for, so you just **select a person to message**.
- **My Health portal:** for the older adult. They tap **"I'm Margaret"** and get a large-print view of their own medicines, big "I took it" checkboxes, **"Ask Kevin to pick up my refill"**, an **"🚨 I need help"** button, messages from family, and the same voice AI.
- **Live between the two:** both portals read the same records in the browser, so when Mom checks off a dose or sends a message, it appears on the caregiver's screen right away. Refill requests and help alerts pop up as banners with one-tap replies.

**What each portal includes:**
- **Today dashboard:** dose checklist, refills due this week, next doctor visit, and an automatic interaction screen across the whole med list
- **Medications:** refill countdowns ("4 days left, refill by Thu"), "Picked up" button, printable med list, refill reminders exported to any calendar (.ics)
- **Doctor visits:** upcoming and past visits, questions to ask, notes afterward, printable visit sheet, "Prepare questions with AI"
- **Drug lookup:** official FDA label sections (side effects, interactions, **use in older adults**, boxed warnings), most-reported problems from FDA adverse event reports, recent FDA recalls, and links to WebMD, MedlinePlus, DailyMed and PubMed
- **CareKeeper AI (text or voice):** a Claude-powered assistant that knows the parent's meds, conditions and allergies and answers from FDA label data. You can speak questions with 🎤 and turn on 🔊 Talk back to hear the answers.
- **Multiple people:** switch between Mom and Dad (Caregiver portal)
- **Private by design:** all records and messages stay in the browser (localStorage), with a backup/restore option. Only the questions you ask go to the AI.

## Why GenAI (and not a simple app)
A normal tracker can store a med list, but it can't answer *"Mom is 78, takes warfarin and lisinopril, and has kidney issues. Can she take Advil for her knee?"* in plain language. GenAI turns long FDA labels into a direct, personalized, spoken answer for a stressed non-medical caregiver. **Retrieval** (FDA labels for the drugs she actually takes, plus tool calls for any other drug) keeps the answers grounded so the model isn't guessing.

## How it works
```
Browser (GitHub Pages, static)                     Cloudflare Worker (free)            Anthropic
┌───────────────────────────────┐   question +     ┌────────────────────────┐          ┌─────────┐
│ Tracker data in localStorage  │   profile +      │ hides API key           │  ─────▶ │ Claude  │
│ openFDA / DailyMed / FAERS /  │── FDA excerpts ─▶│ safety system prompt    │  ◀───── │         │
│ RxNorm lookups (RAG context)  │◀── answer + ─────│ tools: FDA label, FAERS │          └─────────┘
│ Voice: Web Speech API         │    sources       │ rate limit + origin lock│──▶ api.fda.gov
└───────────────────────────────┘                  └────────────────────────┘
```
If the AI isn't reachable, the chat **still works**. It answers straight from the FDA label text and labels the reply "answered from FDA label text", so a live demo never goes blank.

---

## Setup (about 15 minutes)

### 1. Put the site on GitHub Pages
1. Create a **public** repo on GitHub, e.g. `carekeeper`.
2. Upload everything in this folder **except** the `worker/` folder (uploading it is harmless, but it isn't needed). The root link opens a chooser; you can also link straight to `…/carekeeper/?portal=care` or `?portal=me`.
3. Repo → **Settings → Pages** → Source: *Deploy from a branch* → Branch `main`, folder `/ (root)` → Save.
4. After about a minute your site is at `https://YOUR-USERNAME.github.io/carekeeper/`.

### 2. Create the AI proxy (keeps your Claude key secret)
> **Don't paste your API key into the website code.** GitHub Pages repos are public, and Anthropic automatically revokes keys found in public GitHub repos, so the chatbot would stop working during your demo.

1. Get an API key at **console.anthropic.com** (add a few dollars of credit; each question costs a few cents at most).
2. Sign up free at **dash.cloudflare.com** → **Workers & Pages → Create → Create Worker** → name it `carekeeper-ai` → **Deploy**.
3. Click **Edit code**, delete the sample, paste all of `worker/worker.js`, then **Deploy**.
4. Worker → **Settings → Variables and Secrets → Add**:
   - `ANTHROPIC_API_KEY`: type **Secret**, value = your key
   - `ALLOWED_ORIGINS`: type **Text**, value = `https://YOUR-USERNAME.github.io`
5. Open the worker URL in a browser. You should see `"ok":true` and `"keyConfigured":true`.

### 3. Connect the site to the proxy
Edit `js/config.js` in your repo and set:
```js
AI_ENDPOINT: 'https://carekeeper-ai.YOUR-SUBDOMAIN.workers.dev',
```
Commit. The chat badge changes from "FDA data mode" to **"AI + FDA data"**.

### 4. Test like the classroom computer will
Open the site in an **Incognito/Private window** (signed out) in **Chrome or Edge**, then:
- Pick **I'm a caregiver** → **Try it with a sample family**
- **Messages → select Margaret → "Open Margaret's portal ↗".** The second tab is Margaret's **My Health** portal. Check off a dose and tap "Ask Kevin to pick up", and it appears in the caregiver tab right away.
- Ask a question by typing, then by 🎤 (allow the microphone when Chrome asks)
- Click every "Read more" link once (WebMD, MedlinePlus, DailyMed)

---

## 5-minute presentation plan (3 slides max, PDF, clickable link)
| Time | What | Slide |
|---|---|---|
| 0:00–0:45 | The problem and who it's for (caregivers of aging parents) | Slide 1: problem + audience |
| 0:45–1:15 | Why GenAI + grounding (FDA RAG + tools, safety rules) | Slide 2: architecture + value prop |
| 1:15–3:45 | **Live demo** (below) | Slide 3: link + QR code |
| 3:45–5:00 | Audience questions / let them ask the bot | |

**Demo script (two browser tabs: Caregiver portal and Margaret's My Health portal, already connected):**
1. **Caregiver tab, Today:** "Warfarin runs out tomorrow, and CareKeeper flagged that Mom's ibuprofen interacts with her warfarin *according to the FDA labels*."
2. **Switch to Mom's tab:** check off her 6 PM warfarin, then tap **"Ask Kevin to pick up."**
3. **Back to the caregiver tab:** the dose shows ✓ with the time, and the refill request appears as a banner. Tap **Reply "I'll pick it up."**
4. **Mom's tab:** tap 🎤 and ask *"Can I take ibuprofen with my warfarin?"* with 🔊 Talk back on. Then show **🚨 I need help**, and the caregiver tab flashes red.
5. Invite the audience to ask anything (Drug lookup and "Prepare questions with AI" are good extras if there's time).

**Before the demo (on the classroom computer, signed out):** open the site, pick Caregiver → **Try it with a sample family** → Messages → **Open Margaret's portal ↗**. Leave both tabs open. If the mic is blocked, type instead.

## Likely Q&A (be ready)
- **"How do you prevent hallucinations?"** Each answer is grounded in the official FDA label for the drugs on her list. Claude can call tools to fetch labels and adverse-event data for any other drug. The system prompt requires naming the source and saying when the data doesn't cover something. Sources are shown under every answer.
- **"Isn't this medical advice?"** No. It never changes doses or diagnoses, it shows emergency guidance (911 / Poison Control / 988) for red-flag symptoms, and it always points back to the doctor or pharmacist.
- **"Why not just WebMD?"** WebMD is generic. CareKeeper knows *this* parent's 5 meds, age, allergies and refill dates, checks every pair automatically, and you can talk to it. WebMD links are still included for further reading.
- **"Where is the health data stored?"** Only in the user's own browser. There's no account and no database, which avoids most privacy and HIPAA exposure for a pilot.
- **"How do the two portals talk?"** They share one record store in the browser and listen for each other's changes, so updates appear instantly. This fits a family that shares a home tablet or computer. Messaging between separate phones would need accounts and a server, which is the next step after the pilot.
- **Limits:** the interaction screen matches drug names and classes in label text, so it's not a full clinical interaction database. FAERS counts are reports, not proof of causation. Voice input needs Chrome or Edge. Messaging works between the two portals on the same device (e.g., a shared family tablet); cross-device messaging is planned.

## Pilot plan / next steps
Test with 5–10 caregivers for two weeks and collect feedback on refill accuracy and answer usefulness. Next: accounts so caregiver and parent can message from their own phones, SMS refill reminders, pill-bottle photo scan, and Spanish voice support.

## Data sources
openFDA drug labels, adverse events (FAERS) and enforcement reports · DailyMed (NLM) · RxNorm spelling API (NLM) · links to MedlinePlus (NIH), WebMD, PubMed.

## Team contributions
*(Doesn't count toward the page limit. Fill in specifics.)*
| Member | Contributions |
|---|---|
| Name 1 | |
| Name 2 | |
| Name 3 | |
| Name 4 | |

## Files
```
index.html            app shell
css/styles.css        styling (large, readable text; mobile + print layouts)
js/config.js          ← put your worker URL here
js/portal.js          which portal this tab is (?portal=care or ?portal=me)
js/app.js             screens for both portals, messaging, forms, voice, printing, calendar export
js/store.js           shared local data for both portals (people, meds, refills, visits, messages, sample family)
js/drugdata.js        FDA/NIH lookups + interaction screening
js/chat.js            AI request, FDA-only fallback, safety banner
worker/worker.js      Cloudflare Worker: Claude proxy with FDA tools
```
