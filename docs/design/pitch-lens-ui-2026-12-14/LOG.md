# Pitch Lens UI — design log (2026-12-14)

Scope: everything a rep sees. The Chrome extension's two pages are the main work: the capture page
(`extension/capture.html`, `src/capture.ts`) and the Meet side panel (`extension/panel.html`, `src/panel.ts`), which
share `extension/capture.css`. The web app (`backend/app/ui/`) got fixes: touch targets, the captured-calls guide's
copy and drawings. The coaching workspace itself was already at 9.1 (see `../webapp-ui-2026-12-01/LOG.md`).

## Where it started

Captured every page, state, width and theme with the harness below (116 frames). What held it back:

- **Panel:** a generic list. The suggested reply was body-size text among other body-size text. The evidence was loose
  bullets of quotes, nowhere near the words they came from. Labels were developer strings
  ("customer · Processed automatically · Source time 0:18.0–0:23.0").
- **Capture page:** off the system entirely: system-ui, its own palette, its own buttons. A disabled Stop button
  looked enabled (`#stop` outranked `button:disabled`). The pre-call check was one run-on paragraph.
- **Web app:** cite buttons, `/baseline` tabs and three disclosures under 44px on touch; the guide still said the
  extension "always connects to 127.0.0.1:8000" (wrong since hosting) and drew the old extension.

## Directions

Rendered three directions for each extension page on one comparison page (`directions/index.html`).

| | Panel (320–480px, glanced at mid-call) | Verdict |
|---|---|---|
| A | **Prompter**: the reply first, on a dark card, large enough to read aloud. Under it, the customer's line marked where the evidence is; review docks at the bottom | **Chosen** |
| B | Marked script: the whole call as a script, coaching inline under the turn it answers | Rejected as the main view: the reply scrolls away as the call grows. Its compact "call so far" was borrowed |
| C | Cue cards: one card per note, swipe between them | Rejected: hides the reply behind a gesture and splits evidence from words |

| | Capture page (a Chrome tab beside Meet) | Verdict |
|---|---|---|
| A | **Checklist**: numbered setup steps; the pre-call check resolves row by row and proves coaching on a made-up line, marked in the product's own grammar | **Chosen** |
| B | One sheet: a single form, the check as a status bar | Rejected: the check is the moment that earns trust, and a bar hides it |
| C | Booth: a dark recording-studio view with meters and a clock | Rejected as the page: setup is most of the time spent here. Its live meters and clock were borrowed for the call column |

Obvious choice named and avoided: a chat transcript with an "AI suggestion" card. The panel instead treats the reply
as a line you're about to say, and the customer's words as the source it came from.

Signature moments:

- **Panel, coaching arrives** (staging, evidence then advice): the card eases open, the reply rises in, the highlighter
  sweeps each cited phrase in reading order, the numbers pop onto them, then the notes follow through.
- **Capture page, the check** (anticipation then payoff): rows resolve top to bottom, then a made-up customer line is
  marked exactly as a real one will be in the panel, with the reply under it. The rep sees the product work before
  the call, not a "connected" badge.

## System

The web app's tokens are the system. `extension/capture.css` copies its `:root` blocks (light and dark) verbatim, and
`extension/tests/tokens.test.mjs` fails if any value drifts. The extension adds only what the web app has no word for:

- `--prompt-bg`, `--prompt-ink`, `--prompt-2`, `--prompt-accent`, `--prompt-line`: the reply card. A dark slab in light
  mode; in dark mode it's raised and ringed with the lime at 22% instead.
- `--live`: the red of a recording, used only for the live dot and clock.

Voices, as in the web app: Source Serif 4 for words a customer said (and page titles), DM Sans for the interface and
the coach, DM Mono for measured things (times, statuses, counts). Fonts are self-hosted in `extension/fonts/` with
their OFL licences. Icons (`extension/icons/`) are the brand mark: the lime stroke on forest. The 16px icon is drawn
separately on whole pixels so it stays crisp.

Line grammar, shared by the capture page's script and the panel's "call so far": `WHO · m:ss`, with a tag only when the
line is an exception (`NEEDS REVIEW` dashed in the concern ink, `AUTO`, or `NOT REVIEWED` after the session ends).
Customer words are serif; yours are sans and quieter.

## Motion

Every animation, its principle and its numbers. Reduced motion collapses all of them to 1ms and stops the live dot.

| Where | What | Principle | Timing |
|---|---|---|---|
| Panel | Reply card height eases to fit the reply (WAAPI) | Slow in / slow out | 180–420ms by distance, `cubic-bezier(.22,1,.36,1)` |
| Panel | Reply and fact note rise in | Staging | 420ms ease-out |
| Panel | Highlighter sweeps each quote | Follow-through, in reading order | 520ms ease-out, 140ms apart |
| Panel | Quote numbers and "based on" numbers pop | Squash and stretch (overshoot) | 320–360ms `--ease-pop`, after the sweep |
| Panel | Notes rise | Overlapping action | 240ms, from 420ms, 90ms apart |
| Panel | Review dock slides up (`@starting-style`, Chrome 117+) | Anticipation | 240ms ease-out |
| Panel | Loading dots after "Getting coaching…" | Secondary action | 1.2s loop |
| Capture | Check spinner, then tick pop | Anticipation then payoff | spin .8s linear; pop 320ms, second row 110ms later |
| Capture | Sample appears, card height eases, marks sweep | Staging | rise 420ms; sweep 560ms from 180ms, 160ms apart |
| Capture | Script lines rise as they arrive | Slow out | 240ms ease-out |
| Capture | Live dot pulse, caption caret | Secondary action | 1.6s / 1s loops |

Entrances play once per result. The panel polls every 3s, so a snapshot of what's on screen guards every render, and
`.is-fresh` is set only when a result lands for the line already showing.

## Copy

Written for a rep in the middle of a call: short, second person, no system vocabulary.

- "Say next", "Latest customer turn · 0:24", "Check before coaching", "1 to confirm", "Up to date", "No lines yet".
- The check speaks in outcomes: "Running on this computer.", "Ready. Claude (claude-opus-5-5) answered in 1.2 s.",
  "Can't reach https://… Open it in a Chrome tab to sign in, then check again."
- Consent names who hears the audio: "agreed to ElevenLabs transcribing their audio", or "…being transcribed on this
  computer" with Local Whisper.
- The guide's troubleshooting now matches hosting: sessions live in memory, and Pitch Lens restarts after six hours
  without use and on every update.

## Layout

- Capture page: setup (27rem) beside the call (1fr) from 960px. Below that it's one column, and once a call starts the
  call moves above the setup (a tab next to Meet is often narrow), with the page scrolled to it. The page title steps
  aside there, because the call's header and status already say what's happening.
- Stop and End live in the call's header and show only in their phase: Stop while capturing, End once stopped. Mid-call
  at 1440×900 the old Stop button sat below the fold.
- Panel: a sticky review dock at the bottom; the line being checked appears there only, not twice.

## Harness (`harness/`)

The harness and the direction mockups were removed from the repository on 16 Dec 2026 and remain in git history.

- `coach_stub.py`: stands in for the Messages API so coaching is deterministic. Its quotes are exact substrings and
  its replies pass the claims check.
- `seed.py`: synthetic Roomwise calls over HTTP (typed, coached, long, a captured Meet call, an ended one, an empty one).
  Seed again after any backend reload; sessions live in memory.
- `frames.mjs`: every target × width × theme, with an extension API shim. Measures sideways scroll, clipped text, touch
  targets under 44px (counting `::before` hit areas, skipping off-screen skip links) and text contrast; logs console
  errors and failed requests. Loops are not waited for when settling.
- `motion.mjs` + ffmpeg: records the arrival and the check for frame-by-frame contact sheets.

## Rounds

### Round 1: 7.0

A fresh critic scored the review pack (26 frames and two motion sheets):
- Apple Design Award categories: Delight 6.8, Inclusivity 6.4, Innovation 7.8, Interaction 6.2, Social Impact 7.4, Visuals 7.4.
- Awwwards criteria: Design 7.3, Usability 6.3, Creativity 7.4, Content 6.8.

It judged the idea real (evidence you can see) but said the glance loop fails when it matters. Its findings, with what changed:

| Finding | Fix |
|---|---|
| The reply card can answer an older line while its label says "latest" | A newer line waiting in the dock dims the reply and says "They said more at 0:37. Confirm it below to update." The label follows state: "Say next", "You could have said" for an earlier turn, "Suggested reply" after the call. |
| The glance surface is a form, and polling disables every button every 3 s | The dock shows the line in serif with two one-tap answers, Customer and Me (keys 1 and 2). Edit words is secondary. Polling never touches controls; only the rep's own confirm locks the dock. |
| Arrival moves the words being read; badges show as dots before they pop | Loading reserves the reply's height with two skeleton lines. `pop` starts at opacity 0. |
| The capture page keeps one layout in every phase | Once a call starts the setup folds to a one-line summary ("Roomwise · 3 facts · ElevenLabs Scribe · Meeting tab only", with Show setup) and the call takes an 880px column with a serif heading. In review, End session is the filled button. |
| The pre-call check proves the wrong thing, and the facts placeholder looks like a set fact | Describe the call is step 1. The check rehearses with the rep's own product and facts (the coaching check takes an optional product). It draws the panel's grammar: numbered marks, notes, and the dark "Say next" card with approved facts dotted. Placeholder: "e.g. Trials last 14 days." |
| Coaching drawn four ways; disabled buttons dashed in one place and solid in another; product field named three ways | The rehearsal uses the panel's card. Disabled buttons match the web (solid, 50%). The field is "Product name" everywhere. |
| Control borders at 2.09:1; kinds rely on colour alone | `--line-2` is #7a8e84 (3.2:1 on paper). Kinds also differ in shape: concerns and next steps are square, questions and next steps are ringed, on cites, mark badges and the recap. Panel status is 12px sentence case, not mono capitals. |
| System vocabulary leaks | Model ids are dropped from the check and data-flow lines. "Streaming · 768s sent" is now "Listening · 12:48". "Timing observations" is now "Pauses" ("about 2.1 s of quiet at 3:12"). The provider tag left the reply card. The native `confirm()` is an inline box: "Review them first" / "End without them". |
| Empty and ended states lead nowhere; automatic lines aren't coached | The latest customer line is coached on its own, once. An ended call shows "What they told you", every goal, concern, question and next step in the customer's words with its time. The no-session panel explains what it will show. |
| Craft | Web cite pins sit under the turn number. "Coach again" is outlined, not filled. The panel has one text edge at 20px. The rule-based page drops its API-reference intro. The header rule stopping at the scrollbar gutter is left as is: on a scrolling page the scrollbar fills that space. |

### Round 2: 7.6

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.2, Inclusivity 7.0, Innovation 8.2, Interaction 7.4, Social Impact 7.3, Visuals 7.8.
- Awwwards criteria: Design 7.7, Usability 7.3, Creativity 7.8, Content 7.9.

Its wow moments: the one-tap "Who said this?" with the stale-reply notice, the evidence marks with the dotted approved-fact underline, and the web margin notes.

Fixed after this round, in code but not yet captured or re-scored:
- Arrival puts evidence first: "based on" fades in with the first number, and the reply rises after the last mark.
- A stale reply's Copy becomes a quieter "Copy anyway".
- Panel labels are 12px and notes 14px.
- The reply card runs full width, so its text sits on the 20px edge.
- Dark-mode recap rings are hollow.
- "Call so far" hides when the list is empty.

Then the rest of its list, also done before round 3:
- **Live capture page:** speaks the panel's grammar. Unconfirmed lines ask "Who said this?" inline with Customer / Me / Edit words (no dashed box). Confirmed customer lines get their marks and a short "You could say". The newest reply is pinned as the dark "Say next" card at the top of the call. A reopened page restores the coaching already given (read from the v2 session view).
- **Rehearsal:** at 960px and wider it fills the empty call column, under "Rehearsal · a made-up customer line". The nested box is gone, the legend is just "Approved fact", and the card's words fade in, not the card. It is placed before it fills, so its entrance plays once.
- **After stopping:** the meters go. Status reads "Capture stopped · 1 line to check, then end the session." Meters say only "Listening"; the clock lives in the header.
- **Empty and no-session panels:** a faded example card and marked line, under a full-contrast "Example" label.
- **Web:** the workspace draft reply is the dark card (prompter tokens shared with the extension). Guide click targets are ringed like focus, not lime. Guide labels use one font, the drawing cards are equal height, and the privacy note starts level with the eyebrow.
- **Arrival:** Copy arrives with the reply, and the gap before the reply is shortened to 110ms per mark plus 170ms.

### Round 3: 7.7

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.4, Inclusivity 7.2, Innovation 8.3, Interaction 7.5, Social Impact 7.4, Visuals 7.9.
- Awwwards criteria: Design 7.8, Usability 7.4, Creativity 7.9, Content 7.6.

Its wow moments: the one-tap attribution dock, evidence marks that run through every surface, the highlight wipe on arrival, the recap, and the web setup headline.

Fixed:
- **Capture reply card:** follows the panel's rules. "Say next" while live, "Suggested reply" once stopped. When newer words wait it steps back and says "They said more at 0:37. Confirm it below to update.", with Copy / Copy anyway. Tested.
- **Rehearsal heading:** shows only with a rehearsal under it.
- **Call column:** sticky while setting up at 960px and wider, so the rehearsal lands in view.
- **One vocabulary:** a waiting line is "To confirm" everywhere (panel tag and status, capture tag, stopped status, guide); after the call it's "Not confirmed". The reply card is "Say next" on the web too, and the fact legend is "Approved fact" everywhere.
- **Arrival:** a skeleton holds the card until the reply lands (panel and rehearsal); the rehearsal figure no longer fades as a whole.
- **Labels:** each phrase stays on one line, and the header row wraps as a whole. "Earlier customer turn" is shortened to "Earlier turn".
- **Stale reply:** steps back by colour (`--prompt-2`), not opacity, so it keeps its contrast in dark mode.
- **Guide drawing:** the panel's status is in sentence case.

Open:
- /baseline still reads as a separate product. It should be ported to the coaching page's layout.
- Empty panels could play the example as a slow loop.
- No signature moment beyond the highlight wipe yet. Candidates: a trace from each cite to its words on Copy, or marks gathering into the recap when the call ends.

### Round 4: 7.9

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.6, Inclusivity 7.4, Innovation 8.4, Interaction 7.9, Social Impact 7.4, Visuals 8.0.
- Awwwards criteria: Design 8.0, Usability 7.8, Creativity 8.0, Content 7.7.

Fixed:
- **Capture card follows the page's phase:** it watches `data-phase`, so the label and the stale rule can't fall out of step wherever the phase is set.
- **Out of date leads the card:** a marked first row (dot, tinted band, weight 600). The reply steps back by colour, weight 400 and opacity .7. Same on both surfaces.
- **Notes name the customer's situation:** the model is now told to write each observation about this customer's people, numbers, deadlines and words, never a generic label. The harness's stand-in coach writes them that way.
- **Arrival:** the whole coaching block (card and notes) eases to its new height, so "Call so far" glides instead of jumping. One loading state, the skeleton; "Getting coaching…" is kept for screen readers.
- **Separators:** "Based on" is set off by a hairline rule instead of a dot, so a wrap can't strand a separator.
- **Rehearsal at narrow widths:** it sits under the checklist instead of inside a row of it, so it's one box, not three.
- **Live at 1280px and wider:** the transcript reads down the left; the reply card and meters hold a sticky right rail, which exists only while it has something in it.
- **Empty example:** kept at the card's real colour inside a dashed frame; only the customer's words are muted.
- **Signature moment, Copy:** the highlighted words and their cites light up once in reading order. Anticipation in the lift, follow-through in the settle.
- **Web setup example:** uses the dark "Say next" card with its cite. "Use the draft" becomes "Use the reply".
- **/baseline:** taken out of the top bar; linked as "Model offline? Try the rule-based coach", and still in the menu.

### Round 5: 7.9

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.6, Inclusivity 7.5, Innovation 8.4, Interaction 7.9, Social Impact 7.4, Visuals 7.9.
- Awwwards criteria: Design 7.9, Usability 7.8, Creativity 8.0, Content 7.8.

The critic's top finding was a violet next-step highlight in the motion sheet. That came from a recording made before the `--trace`/`--hl` variable clash was fixed; it's gone in the new recording.

Fixed:
- **Live caption:** sits at the end of the transcript as the next row, behind a dashed rule.
- **Stopped card:** keeps the open line: "They said more at 0:37. Confirm it below to coach it."
- **Web margin notes:** the composer moves down just far enough to clear the longest note. The draft card's "Based on" sits behind a hairline, as in the extension.
- **Web setup example:** no "e.g." prefix inside the quoted reply, and `text-wrap:pretty`.
- **One-link nav:** hidden when it would only point to the page you're on.
- **Capture page, wide and idle:** the call column shows a dashed example of a coached line until the rehearsal replaces it. Meters are hidden until capture. Checks not yet run use a dashed ring instead of a radio-like circle.
- **Panel with no session:** an "Open capture page" button, which opens or brings forward this meeting's capture page.
- **Dark evidence:** a lighter tint (.24–.27) plus a 2px underline in the kind's colour, so the customer's line no longer outweighs the reply. The dark card's edge goes from 22% to 40%.
- **Copy trace:** a 4px ring in the kind's ink, held, then released, in reading order. Cites pulse to 1.4x. It's recorded in the harness (`panel-copy` in motion.mjs).

### Round 6: 7.9

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.6, Inclusivity 7.2, Innovation 8.4, Interaction 7.9, Social Impact 7.4, Visuals 8.0.
- Awwwards criteria: Design 8.0, Usability 7.8, Creativity 8.0, Content 7.8.

That's the third round in a row at 7.9. Polish has stopped moving the score; what's left is structural.

Fixed:
- **Waiting reply:** one solid colour with no opacity: 7.6:1 in light, 6.3:1 in dark (round 4's opacity had dropped dark to 3.96:1).
- **Card buttons:** 40px tall (44px on touch). Small inline controls ("Edit words", "Show coaching", review chips) get 44px hit areas.
- **No repeats:**
  - The line shown above with its coaching is no longer listed again in "Call so far".
  - The capture transcript drops "You could say" on the line the pinned card answers.
- **Rehearsal:** labelled "Rehearsal · a made-up customer line" wherever it lands, not only in the wide call column.

Open, in order of what the critic says moves the score:
1. **Per-clause evidence in the reply:** cite each part of the reply, and light the reply clause with its source phrase on Copy and hover. Today the model returns the reply as one string, so this needs a schema change (`suggested_reply` as clauses, each with the findings it rests on), prompt work, and an eval check that it doesn't hurt reply quality.
2. **One coaching layout on all surfaces:** card above the line, cites inline (the web moves its gutter badges inline), and notes available on capture lines.
3. **A second signature:** marks gathering into "What they told you" when the call ends. The empty-state example plays its arrival once.
4. **/baseline:** rebuild it in the workspace's layout, or remove it.
5. **1920px:** use the width on the live page.

### The model change: cited reply parts (approved by the user)

**Contract**
- `Advice` gains an optional `reply_basis: [{text, quotes}]`: the reply split into parts, each listing the quotes of the findings it answers.
- The instruction asks the model to fill it, with each part an exact substring of `suggested_reply`, in order.

**Checks on the server** (`reply_parts` in `model_coaching.py`)
- A part must occur in the reply after the previous part.
- It may cite only quotes that are findings.
- Anything else is dropped, not shown.
- A replaced (unsafe) reply has no parts.
- The analysis and the pre-call check both return `reply_parts: [{start, end, quotes}]`.
- Older stored results without parts render as before.
- Tests: `test_reply_parts_cite_only_real_findings_in_reply_order` and `test_replaced_reply_has_no_cited_parts`.

**UI**
- **Panel, capture card and rehearsal, web draft:** each cited part ends with the numbers of the words it answers. In the extension, the header's "Based on" row hides once the reply carries its own cites. The web keeps its interactive header cites.
- **Hover and focus:** a part lights its source words, and the reverse.
- **Copy (panel):** part by part (220ms apart), the reply part tints lime while its source words ring in their kind's ink.
- **Extension test:** a part citing a non-finding renders as plain words.

**Still to check against the real model:** whether replies split cleanly, and whether asking for the basis changes reply quality. Run the evaluation set before relying on it.

### Round 7: 8.0

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.7, Inclusivity 7.4, Innovation 8.6, Interaction 8.0, Social Impact 7.4, Visuals 7.9.
- Awwwards criteria: Design 7.9, Usability 7.9, Creativity 8.1, Content 7.7.

This is the first move off 7.9. The cited reply parts are the critic's top wow moment.

Fixed:
- **Repeated cites:** neighbouring parts that cite the same quotes merge on the server, so one set of numbers shows instead of the same chip twice. The instruction adds: "A part cites a finding only if it answers it or follows up on it." Tested.
- **One cite grammar:**
  - The web hides its header cites once the reply carries its own.
  - Every example card (panel, capture, web setup) cites at the end of the reply part, not in a "Based on" header.
  - Cites on dark cards are filled with the highlighter colour and dark ink.
- **Ended card:** after the call, an unconfirmed line is noted: "They also said something at 0:37 that wasn't confirmed."
- **Copy trace:** now a 3px underline instead of a ring, so a phrase that wraps still reads as one piece. Hover links use the same underline.
- **Accessibility:** cite labels read "answers their question, “Is there a trial…”" instead of a bare number. Part cites are now .75rem and 1.65em.
- **Dark card edge:** back to 20% lime.
- **Second signature, call end:** each highlighted phrase travels from the customer's line into "What they told you". It takes 760ms with a 110ms stagger; the highlighter colour clears as it lands. It runs once, and is skipped with reduced motion. Recorded as `panel-end` in motion.mjs.

### Round 8: 7.9

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.7, Inclusivity 7.3, Innovation 8.5, Interaction 8.0, Social Impact 7.3, Visuals 8.0.
- Awwwards criteria: Design 8.0, Usability 7.7, Creativity 8.1, Content 7.7.

The critic's verdict: both signature motions existed but didn't land. The gather overlapped text and mostly happened below the fold, and the Copy trace was too quiet.

Fixed:
- **Call-end gather:**
  - Once the call ends, the per-line notes fold away and the recap sits right under the line.
  - The line steps back to 35% while its phrases leave. Each phrase arcs up and over, lifted with a shadow, then settles into its group in the kind's highlighter colour, 160ms apart.
  - The recap scrolls into view first.
- **Copy:**
  - The rest of the line, and any highlights the reply doesn't cite, dim to 35–38%.
  - Each reply part tints in its source's highlighter colour as those words light, and stays lit as the trace builds.
- **Panels 900px tall or shorter:** the dock tightens to a two-line quote and a 36px row of choices, and the stale band and actions take less room.
- **Badges:** cites are 1.7em at .75rem semibold.
- **Dark card:** `--prompt-bg` goes to #2a5246. That's 2.03:1 against the page, with the reply text at 8:1 and the stepped-back reply at 4.6:1.
- **Demo content:**
  - The reply's parts plainly answer their sources: "Trials last 14 days." ← the trial question; "That's time for one team to be running well before January." ← the January goal.
  - The live clock reads 0:41, matching the transcript.

### Round 9: 8.0

Scores from a fresh critic:
- Apple Design Award categories: Delight 7.7, Inclusivity 7.6, Innovation 8.6, Interaction 8.0, Social Impact 7.3, Visuals 8.0.
- Awwwards criteria: Design 8.0, Usability 7.9, Creativity 8.2, Content 7.9.

**Correction:** round 8's "each part stays lit as the trace builds" was false. The keyframes ended transparent. Fixed below.

Fixed:
- **Card border bug:** `.prompter` set `border-width:0 0 1px` and then the `border` shorthand, which drew lime lines down both sides of the edge-to-edge card. It's now `border:0; border-bottom`. Capture-page cards keep their full ring.
- **Copy:**
  - Each part tints in its source's highlighter colour (45%) with a 3px underline in that colour. It stays lit as later parts join.
  - The whole proof releases together after the trace.
  - Hover uses the same source colour instead of lime.
- **Call-end gather:**
  - One phrase in the air at a time, 600ms apart.
  - Each phrase leaves its place in the line (the space stays) and starts at the line's type size, then settles at the recap's.
  - Until its turn it's invisible.
  - Kind labels and times appear only when something lands. Phrases from earlier lines fade in after the flights.
- **Waiting reply:** the cites step back with the words (saturation .45, opacity .75).
- **Example cards:** the highlighted words carry the number the reply cites (panel, capture, web setup). The web example's number now passes contrast in dark mode.
- **Stopped review:** "End session" is primary only once nothing is left to confirm.

Still open:
- /baseline is in its own layout.
- On the capture page, numbering restarts per line, and the 1920px width is unused.
- Social Impact: consent and privacy are only stated on the setup page.
- The real-model check of reply parts hasn't been run.

### After round 9: the open items

- **Consent and privacy while recording:** the call column shows "Recording with everyone's agreement." with where
  the audio goes (ElevenLabs Scribe, or this computer) and where final lines and facts go for coaching, read from the
  readiness check with model ids left out. It shows only while starting, capturing or stopping. The Meet panel keeps
  one line under its header while the session is live: "Everyone agreed to this recording. Audio goes to ElevenLabs
  to be transcribed." (or "is transcribed on this computer"), read from the lines' Scribe ids, else from the capture
  page. Tested.
- **Capture page numbering:** marks are numbered across the call in the order lines are coached, so the second
  coached line continues from the first, and the pinned card's cites use the same numbers. Tested.
- **/baseline:** laid out on the coaching page's sheet: the same padding and columns, the call and forms in the
  measure column, Coaching and Session notes in the margin beside it (under it below 1100px, one column on phones).
  The setup uses the coaching page's product-name and approved-facts fields.
- **Real-model check of reply parts:** `backend/examples/evaluate_reply_parts.py` coaches eight fictional calls with
  today's instruction and with the reply_basis sentences removed, reports how cleanly the parts split, and writes the
  replies side by side. Not yet run: it needs an Anthropic API key.
