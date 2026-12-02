# CareKeeper: medication & care tracker for family caregivers

**Who it's for:** adults caring for an aging parent who takes several medications. They're juggling refills, pharmacies, specialists and appointments, often for two parents at once and often from a distance.

**The problem:** On average, older adults take several prescriptions from several doctors. Caregivers keep this information in their heads, on sticky notes and across pharmacy apps. They can't easily tell whether a new over-the-counter pill is safe with everything else, and they show up to appointments without a current med list or their questions.

**Two connected portals (no login, just a private invite link or care code):**
- **Caregiver portal:** for the adult child or relative. Manage one or more loved ones and see their doses, refills and visits.
- **My Health portal:** for the older adult, managing their own medicines. Large print, big "I took it" checkboxes, a one-tap **"Ask Kevin to pick up my refill"**, an **"🚨 I need help"** button, and the same voice AI.
- **Live sync + messaging between them:** when Mom checks off a dose, it shows on the caregiver's screen within seconds. Refill requests and help alerts pop up as banners with one-tap replies. There's a full message thread with quick replies and voice dictation, plus room for more caregivers (siblings, aides) in the same care circle.

**What each portal includes:**
- **Today dashboard:** dose checklist, refills due this week, next doctor visit, and an automatic interaction screen across the whole med list
- **Medications:** refill countdowns ("4 days left, refill by Thu"), "Picked up" button, printable med list, refill reminders exported to any calendar (.ics)
- **Doctor visits:** upcoming and past visits, questions to ask, notes afterward, printable visit sheet, "Prepare questions with AI"
- **Drug lookup:** official FDA label sections (side effects, interactions, **use in older adults**, boxed warnings), most-reported problems from FDA adverse event reports, recent FDA recalls, and links to WebMD, MedlinePlus, DailyMed and PubMed
- **Ask CareKeeper (text or voice):** a Claude-powered assistant that knows the parent's meds, conditions and allergies and answers from FDA label data. You can speak questions with 🎤 and turn on 🔊 Talk back to hear the answers.
- **Multiple people:** switch between Mom and Dad (Caregiver portal)
- **Private by default:** records stay in the browser until you choose **Connect**. Only then is that one person's record shared, through your own Cloudflare database, with whoever has the invite link or code.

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
The same Worker also runs the **care circle** API (`/api/circle/create | join | op | poll`) on a free Cloudflare D1 database. Each portal checks for updates every 4 seconds. Changes are sent as small operations ("add med", "dose taken", "message") so two people editing at once don't overwrite each other. Invite codes are stored hashed.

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

### 2b. Turn on sharing + messaging (D1 database, ~3 minutes)
1. Cloudflare dashboard → **Storage & Databases → D1 SQL Database → Create** → name it `carekeeper` → Create.
2. Open your worker → **Settings → Bindings → Add → D1 database** → Variable name **`DB`** → pick `carekeeper` → Save (then **Deploy** if asked).
3. Open the worker URL again. It should now also say `"sharingDatabase":true`. Tables are created automatically on first use.

### 3. Connect the site to the proxy
Edit `js/config.js` in your repo and set:
```js
AI_ENDPOINT: 'https://carekeeper-ai.YOUR-SUBDOMAIN.workers.dev',
```
Commit. The chat badge changes from "FDA data mode" to **"AI + FDA data"**.

### 4. Test like the classroom computer will
Open the site in an **Incognito/Private window** (signed out) in **Chrome or Edge**, then:
- Pick **I'm a caregiver** → **Try it with a sample family**
- **Messages → Connect with Margaret → Open in new tab.** The second tab opens Margaret's **My Health** portal. Type her name, then check off a dose, tap "Ask Kevin to pick up", and confirm it shows up in the caregiver tab within about 5 seconds.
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

**Before the demo (on the classroom computer, signed out):** open the site, pick Caregiver → sample family → Messages → Connect with Margaret → Open in new tab → enter "Margaret". Leave both tabs open. If the mic is blocked, type instead.

## Likely Q&A (be ready)
- **"How do you prevent hallucinations?"** Each answer is grounded in the official FDA label for the drugs on her list. Claude can call tools to fetch labels and adverse-event data for any other drug. The system prompt requires naming the source and saying when the data doesn't cover something. Sources are shown under every answer.
- **"Isn't this medical advice?"** No. It never changes doses or diagnoses, it shows emergency guidance (911 / Poison Control / 988) for red-flag symptoms, and it always points back to the doctor or pharmacist.
- **"Why not just WebMD?"** WebMD is generic. CareKeeper knows *this* parent's 5 meds, age, allergies and refill dates, checks every pair automatically, and you can talk to it. WebMD links are still included for further reading.
- **"Where is the health data stored?"** In the user's own browser by default. When a family connects, that one person's record and their messages are stored in the team's Cloudflare D1 database, reachable only with the private invite code (stored hashed). For a real launch we'd add proper accounts, encryption and a HIPAA-eligible host; for a pilot with test users this keeps setup simple and login-free.
- **"How do the two portals talk?"** Both portals check the care circle every few seconds. Each change is a small operation (dose taken, med edited, message), so edits from two people merge instead of overwriting each other.
- **Limits:** the interaction screen matches drug names and classes in label text, so it's not a full clinical interaction database. FAERS counts are reports, not proof of causation. Voice input needs Chrome or Edge. Messages arrive within about 4 seconds, not instantly, and there are no push notifications to a closed phone (yet). Anyone holding an invite code has access, so codes should be shared privately.

## Pilot plan / next steps
Test with 5–10 caregivers for two weeks and collect feedback on refill accuracy and answer usefulness. Next: SMS/push alerts when the app is closed, pill-bottle photo scan, revocable per-person invites, and Spanish voice support.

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
js/store.js           local data (people, meds, refills, visits, messages, sample family)
js/sync.js            care-circle sharing: invites, live sync, messages
js/drugdata.js        FDA/NIH lookups + interaction screening
js/chat.js            AI request, FDA-only fallback, safety banner
worker/worker.js      Cloudflare Worker: Claude proxy with FDA tools + care-circle API (D1)
```
