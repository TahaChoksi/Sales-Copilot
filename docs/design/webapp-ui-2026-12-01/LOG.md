# Web app UI — design log (2026-12-01)

Scope: the local web app served by FastAPI — `/` (`coach.html`, model coaching) and
`/baseline` (`index.html`, rule-based testing workspace). Both share one stylesheet.

## Direction

Rendered four directions on one comparison page (`directions/index.html`):

| | Direction | Verdict |
|---|---|---|
| A | **Marked transcript** — the call is typeset like a script; coaching marks the exact customer words it relies on with a highlighter, notes sit in the margin, the reply appears as a draft of your next line | **Chosen** |
| B | Console — dark three-pane tool, keyboard first | Rejected: the generic dark "AI tool" look; evidence reads as tags |
| C | Spine — sequence diagram, customer left / you right | Rejected: ragged-left serif is hard to read, tags lose the quotes, collapses into chat bubbles on phones |
| D | Prompter — one huge quote and reply for glancing mid-call | Rejected as the main view: hides the transcript and summarises evidence into chips |

Why A: the product rule "recommendations must be explainable using transcript evidence" becomes
the interface. You see which words the advice rests on, in place, before you read the advice.
Borrowed from D: the reply in a large, speakable voice. Borrowed from B: keyboard movement.

Obvious choice named and avoided: chat bubbles + a sidebar of AI cards.

Signature moment (staging: evidence before advice): when coaching returns, the highlighter sweeps
across each cited quote in reading order, the citation numbers pop, margin notes follow through,
then the draft reply unfolds under the turn it answers.

## System

Inferred from the existing UI (`style.css` before this work and `extension/capture.css`):
forest/teal ink on a pale green-grey paper, lime brand mark, amber focus ring, 14–16px card radii.
Kept and formalised as tokens at the top of `backend/app/ui/style.css`.

Three typographic voices, each with one job:

- **Said** — Source Serif 4: verbatim customer words (the evidence).
- **Suggested / UI** — DM Sans: the coach and the interface (DM Sans was already named in the old CSS).
- **Measured** — DM Mono: turn numbers, times, model names, counts.

Fonts are self-hosted Latin subsets in `backend/app/ui/fonts/` (OFL-1.1, licences alongside).
No runtime requests leave the machine.

## Iterations

The per-iteration stylesheets, the **Iterations** slider and the direction mockups were removed from the repository on
16 Dec 2026; only the current `backend/app/ui/style.css` is kept. They remain in git history before that date.

(Scores and fixes are appended per round below.)

### Round 1 — iteration 1 scored 6.9 (original 4.4)
Critic: Design 7.2 · Usability 6.4 · Creativity 7.3 · Content 6.5.
Wow: margin notes on the baseline of the line they cite; the context rail during "reading"; reply as the next line.
Biggest problems: Coach hidden until hover; reveal leaves holes and the reply arrives ~3.7 s late;
cites aren't linked to highlights; muddy dark-mode highlights; contrast (YOU labels 3.06:1, field
borders 1.64:1); 28px touch targets; focus rings lose pill shape; composer baseline off by 10.8px;
empty state misaligned (ol not a grid); jargon in model meta and disclosure; /baseline off-system.

### Round 2 — iteration 2 scored 7.2
Critic: Design 7.4 · Usability 6.8 · Creativity 7.6 · Content 7.0.
Wow: two-way evidence linking; "rests on ①②③"; honest reading state.
Problems: badge hover blanks the number (generic button:hover wins); badges do nothing when the quote is
off screen; error sits in the margin; dark highlights harsh and leak past quotes; /baseline reads as a
different product and shows "Neutral" next to a price objection; native validation bubble; vague phone
nav labels; review pill overlaps; composer toggle reads as two labels; facts popover doesn't close;
gap in text before cites pop; "sentiment not set up" jargon; bare setup and empty states; no signature.

### Round 3 — iteration 3 scored 7.3
Critic: Design 7.6 · Usability 6.6 · Creativity 7.8 · Content 7.0 (captured with headless Chrome, motion paused frame by frame).
Wow: colour-per-finding traced from highlight to note to "Rests on" badges; quote tooltips; sweep stagger.
Problems: ghosts measured before the scroll (≈135px off) and fade out instead of becoming the note;
reply below the fold after coaching; focus lost to <body>; tooltips cause horizontal scroll on phones;
cite click lights the wrong quote; text reflows when badges appear; loading cue lives in the margin;
navs differ between pages; dark highlights as tinted text read worse than body text; jargon in disclosure.

### Round 4 — iteration 4 scored 7.5
Critic: Design 7.6 · Usability 7.0 · Creativity 8.0 · Content 7.5.
Wow: quotes becoming the evidence behind advice — "motion that carries meaning".
Problems: landing measured during the note's own entrance (≈2px snap); ghost starts as a misregistered
double image and wraps differently; ghosts cross the sticky header; landing scroll hides note 1 under the
header; toast covers the reply; 15px strip beside sheets (scrollbar gutter); textareas clip and show resize
handles; weak Coach affordance; no row focus for j/k; amber focus clashes; skeleton empty state reads as
loading; setup rail misaligned; "session has ended" for unknown ids; ambiguous phone nav; stuttering draft header.

### Round 5 — iteration 5 scored 7.5 (plateau)
Critic: Design 7.7 · Usability 6.9 · Creativity 8.1 · Content 7.4. Registration measured exact (first glyph ≤0.01px).
Problems: transcript re-wraps when badges are inserted; draft overlaps the composer in early frames; arc enters
the header; wrapped ghost overlaps lines below; ghost crosses visible note labels; weight jump and quote marks
popping at the swap; loading chip below the fold; card clipped after landing; hover-linking dims notes on touch;
setup placeholder reads as disabled; chrome drifts between pages.
Plan for 6: scroll first, then fly; ghosts drawn at the note's native size and scaled up at launch (landing is a
no-op); each note appears as its quote lands; citation pins move to the gutter so text never reflows.

### Round 6 — iteration 6 scored 7.6
Critic: Design 7.8 · Usability 7.2 · Creativity 7.8 · Content 8.0. Landing measured 0.0px.
Problems: the launch is faked (wrapped quotes fade in mid-air); flights cross transcript text at low opacity;
flights start before the highlight finishes; draft unfold overlaps the composer; off-screen findings unreachable
from the draft; dark highlights muddy; sheet gutter strip; badge sizes jump on phones; nav weight jitter;
baseline vocabulary ("Salesperson", "Buying signal: Neutral") reads as intent.
Plan for 7: two-ghost morph (source-shaped → note-shaped) on one glyph path; mark → lift → land sequencing;
upward-first arc with a paper halo.

### Round 7 — iteration 7 scored 7.9
Critic: Design 8.0 · Usability 7.6 · Creativity 8.2 · Content 7.6. Registration ≤0.2px launch / ≤0.01px land, light and dark.
Problems: the two-copy cross-fade shows the phrase twice mid-flight; a trailing wrapped line crosses live text;
mobile holds open space before notes appear; boxy focus on the setup title; raw model id; sheet gutter strip;
weak disabled save; skip link over the logo; header lets headings show through; empty canvas below the composer;
mobile nav renames pages; dark highlights low-chroma; /baseline label grammar and table/select details.
Plan for 8: one continuous single-line element whose visible width opens from the source fragment and closes on
the note's first line; remaining note lines unroll; a "nothing to mark" note when the chosen line has no finding.

### Round 8 — iteration 8 scored 7.5 (regression)
Critic: Design 7.6 · Usability 7.0 · Creativity 8.0 · Content 7.8. Landing 0.00px on every visible glyph.
Cause of the drop: a ReferenceError (`lhT` undefined) in the landing path left the coached line's note blank
for ~700ms. My checks measured geometry but not the console — console errors are now a gate.
Also: doubled smear during lift-off; hard width clip slices glyphs; phone setup puts the explainer on top;
skip link peeks; sheet open shifts the page; Coach pills clutter the gutter after coaching; two primaries.

### Round 9 — iteration 9 scored 7.9
Critic: Design 8.0 · Usability 7.4 · Creativity 8.3 · Content 8.0. No console errors; all notes land.
Problems: shallow rise when the note shares the source's row (brief overprint); soft edge still shows a partial
glyph; off-screen evidence lands unseen; reveal finishes ~2 s after the reply; Coach pills reserve gutter space
and clutter at rest; near-duplicate micro sizes; nav width differs (button border); sheet gutter strip persists;
developer model id; setup start enabled when empty; highlight bleeds into the gutter.

### Round 10 — iteration 10 scored 7.9 (third round at 7.9)
Critic: Design 8.0 · Usability 7.4 · Creativity 8.3 · Content 8.0. Reduced motion verified clean.
Problems: font-size animated for the whole flight (layout every frame); single-line landing then a second-line
pop and late quote marks; two flights overlap; scroll lands mid-sentence under the bar; About opens off-screen;
notes repeat the quote under the highlight on phones; touch Coach <44px and no coached label; dark fills heavy;
setup title reads as a heading with an unexplained disabled button; sheet field rhythm; /baseline on another grid
with segmented tabs and three names; mixed focus idioms; review pill over content at 1024.

### Iteration 11 (built)
Flight on transform:scale for 85% of the path, real type size for the last frames, folds into the note's wrap
(quote marks included) before landing — measured 0.00px on every glyph at both ends, no post-landing reflow.
Launches serialised in reading order (180 ms). Scroll snaps between rows. About opens into view. "Coach again".
Phones drop the repeated quote; 44px touch Coach; full-width sheets. Lighter dark fills. Setup field affordance and
start hint. One underline nav idiom; one "current" indicator during j/k. /baseline on the coach grid, underline tabs.

### Round 11 — iteration 11 scored 7.5
Critic: Design 7.6 · Usability 7.2 · Creativity 7.8 · Content 7.0. Five rounds now sit between 7.5 and 7.9;
critics disagree with each other (this one wants the quote back in phone notes, which round 10 asked to remove).
Problems: flights 1 and 2 still launch together (sweep end dominates the stagger); quote lands before its note
frame; font-size still animates in the tail; narrow widths lose the quote and the off-screen cue; mobile bar vs rule
misalignment; loud "Coach again" on phones; correction sheet weight and disabled contrast; small close button;
scroll jumps between sheets; developer copy; duplicated setup copy; "YOU / NEXT"; dark hues; /baseline naming
and selection; translucent header; tooltip covers text; j/k focuses buttons, not turns.

### Round 12 — iteration 12 scored 7.5
Critic: Design 7.6 · Usability 7.0 · Creativity 8.0 · Content 7.3. Estimates ~8.5–9 once its list is fixed.
Real defects found: flights still overlap (nextLaunch = delay + 300 < 640 ms duration); the ghost lands without the
hanging opening quote (clipped), so the mark pops in; the long single-line leg runs past the column; the rise grazes
the row above. Also 768px gutter collisions, cryptic off-screen carets, muddy dark fills, note edge alignment, faint
j/k focus, sheet copy repetition, "Built on" shown for findings the reply doesn't use, /baseline tab alignment.
Six rounds have now landed between 7.5 and 7.9 with fresh critics; paused to ask how to proceed.

### Round 13 — same critic re-graded iteration 13: 7.9 (from 7.5)
Design 8.0 · Usability 7.6 · Creativity 8.2 · Content 7.6. Its 16 items: 10 fixed, 5 partly, 1 not (360 sticky cut).
Flight now lands identically to the note (hanging quote, colour, weight) and runs one at a time.
Remaining: ~55px column overshoot mid-travel; 360px dark sentence cut; hidden Coach controls reserve space at
768–1099; header divider renders as a stray "("; ↑ cramped against its badge; notes lost the colour circle; Coach on
the focused row is faint; "evidence" label reads as "the draft is evidence"; /baseline underline and turn inset;
flights take ~2.1 s; dark "Coach again" pill too loud.

### Round 14 — same critic re-graded iteration 14: 8.1 (from 7.9)
Design 8.3 · Usability 7.9 · Creativity 8.3 · Content 7.9. Fixed: column overshoot, 360 cut, arrows, note circles,
Correct sheet, header divider, label, pacing, dark pill. Open: rows jump on hover at 700–1099 (display:none → flex);
768 touch pills widen line→note gaps; "Coach again" wide at mid widths; focused-row Coach too light; /baseline bar
touches text; phone note circle breaks the 16px gutter; one doubled frame at lift-off. Critic's path past 9: a second
signature — the draft's "uses ①②③" visibly linking to the notes on hover.

### Round 15 — same critic re-graded iteration 15: 8.2 (from 8.1)
Design 8.3 · Usability 8.0 · Creativity 8.6 · Content 7.9. Fixed: row jumps, focused-row Coach, /baseline bar, phone
circles; lift-off mostly. Thread judged "a real idea" but: cuts through body text (route it through the channel
between columns), tooltip covers the reply and repeats the note (show only when no thread), lands across note text,
and badge hover also dims every highlight (pick one signal). Mid-width rows sized by the reserved Coach area (37px
of air under one-line turns). "Coach  again" double space.

### Iteration 16 (built)
Threads route orthogonally: up out of the badge, along empty lanes (card padding / gap above the card), up the
channel between columns or beside the text, into the note's circle — they cross no text or badge. Tooltip only as a
fallback when no note is visible; badge hover no longer dims every highlight. Mid-width rows take their natural
height on pointer devices. Found and fixed a 360px regression: row snapping left 16px of the previous row (and its
last line) under the bar; rows now snap flush to the bar edge. 0 cut lines at 360/390/768/1024/1440.

### Round 16 — same critic re-graded iteration 16: 8.3 (from 8.2)
Design 8.4 · Usability 7.9 · Creativity 8.7 · Content 7.9. Thread fixed: "a quiet, right-angled citation line".
Open: thread lane runs 8px inside the card border (reads as a second border); fallback tooltip covers a note at 1024;
hanging Coach overlaps the next row's label at 1024 for one-line turns; "Coach again" double space (button gap);
dark note tint reads as a smudge. Next gains: Content/Usability — show which approved fact the reply uses.

### Round 17 — same critic re-graded iteration 17: 8.4 (from 8.3)
Design 8.5 · Usability 8.1 · Creativity 8.7 · Content 8.2. Fixed: thread lane, off-screen chip, flat tint, single space.
Fact marking "a real gain for trust". Open: mid-width Coach covers its own speaker label (leaky backing); fact shown
twice and its underline reads as a link; "uses" twice in one card; bulleted fact line; stray ring on an away badge at
768 touch; uneven touch rows at 768. Path past 9: a first-run moment as good as the coached state.

### Iteration 18 (built)
First-run specimen on the setup page: a labelled example line whose highlight sweeps in, its note, and a draft that
quotes the first approved fact you type (live). Mid-width Coach sits beside its speaker label (gutter 8.75rem), never on
it or below it — probe: 0 overlap with own or next label, no row movement. Fact mark is a dotted underline plus
"Approved fact, quoted as written"; evidence label is "based on". Hover ring only on real pointers.

### Round 18 — same critic re-graded iteration 18: 8.5 (from 8.4)
Design 8.6 · Usability 8.3 · Creativity 8.9 · Content 8.3. Fixed: Coach beside label, even touch rows, no stray ring,
quiet fact mark. First-run example "the most Apple moment on the page". Open: its follow-up question invents context
(honesty breach); its draft line is unlabelled; it grows while typing; the placeholder fact looks entered; duplicate
highlight in step 2; 1024 pill 5px past the page edge; faint fact legend. Beyond 9: sheets and /baseline to the
coach page's standard.

### Round 19 — same critic re-graded iteration 19: 8.6 (from 8.5)
Design 8.7 · Usability 8.3 · Creativity 8.9 · Content 8.3. Fixed S1–S5, pill edge, legend. Secondary surfaces "a clear
step up". Open: enabled Save looks secondary (C1); sheet copy says "both boxes" and styles an editable field as muted
(C2); checked box shows no tick (C3); strike-through on the coach's reply (C4); toasts render behind open sheets (C5);
nested coloured rules on /baseline (C6); /baseline cites evidence it doesn't mark (C7); example clamp cuts the fact
mid-phrase and drops the question; "e.g." underlined; "Download selected" enabled with nothing selected.
Critic's estimate after these: 8.9–9.1.

### Iteration 20 (built)
Root cause behind C1/C3: with a sheet open the page rendered at 1 fps (backdrop-filter blur over the whole window), so
transitions stalled — the enabled Save stayed outlined and the checkbox tick stayed at scale(0). Removing the blur:
49 fps with a sheet open. Toast moved into the top layer (popover) so confirmations read above sheets. Sheet copy names
the two boxes to redact; no strike-through on "Coach said"; Download disabled until a selection. /baseline marks each
rule's evidence words in the turn (concern colour) and keeps one rule per panel. Example trims long facts at a word
boundary with the ellipsis outside the mark, keeps the follow-up, and leaves "e.g." unmarked.

### Round 20 — same critic re-graded iteration 20: 8.7 (from 8.6)
Design 8.8 · Usability 8.6 · Creativity 8.9 · Content 8.4. All prior issues fixed; the backdrop-blur root cause noted
as felt-not-seen engineering. Open (minor): Withdraw loses red on hover; sheet focus lands on ×; /baseline panel reads
as database fields and repeats the evidence; toast not anchored to an open sheet. Ambition: give /baseline the
numbered-note + thread link. Critic's estimate with these: ~9.0.

### Iteration 21 (built)
/baseline gets the signature: rule evidence is numbered (pin beside the turn label, number on the highlight), the panel
reads "① from “too expensive”" instead of database rows, and pointing at either end draws the same right-angled
thread through the gap between the columns. Coach page: Withdraw keeps its red on hover; the Saved sheet focuses its
heading (then the first example), the Correct sheet focuses the correction field; with a sheet open, the toast sits at
the sheet's foot. Caught a TDZ ReferenceError on /baseline via the console gate before grading.

### Round 21 — same critic re-graded iteration 21: 8.8 (from 8.7)
Design 8.9 · Usability 8.7 · Creativity 9.0 · Content 8.5. M1–M4 fixed; /baseline signature "works … one system".
Refinements: start the thread at the ① pin (not the sentence's full stop); sit the panel circle on its rule; turn the
"Buying-signal rule" readout into prose. Beyond 9: considered empty/error states on /baseline's other tabs, and a
memorable sense of arrival when coaching completes.

### Iteration 22 (built)
Arrival: the draft's "based on" badges render as outlines while flights are pending and each fills (with a small pop)
the moment its quote lands — the reply visibly collects its evidence; off-screen evidence fills immediately; a
fallback clears any pending badge. /baseline thread starts at the ① pin on the label line and ends at the panel's ①,
now sitting on the panel rule; the rule row is a prose line; notice and empty states use the coach page's grammar.

### Round 22 — same critic re-graded iteration 22: 8.9 (from 8.8)
Design 8.9 · Usability 8.8 · Creativity 9.1 · Content 8.5. B1–B3 fixed; arrival moment "the strongest motion story
in the product", in sync with each landing. Open: fill pop starts with a one-frame shrink (A1); badges also bounce on
entrance, diluting the pop (A2); orphan "Timing observations" heading (E1); doubled empty message (E2);
"labelled"/"labeled" (E3). Critic's estimate after these: 9.1–9.2.

### Iteration 23 (built)
Fill pop now 1.0 → 1.16 → 1.0 (logged: scale never below 1.0, peak 1.14); draft badges fade in without scaling so the
fill is the only spring. /baseline: "Timing observations" hidden while empty; one empty message in Model evaluation;
"labeled" throughout.

### Round 23 — same critic re-graded iteration 23: 9.0 (from 8.9)
Design 9.0 · Usability 8.9 · Creativity 9.1 · Content 8.7. A1, A2, E1–E3 fixed; "meets the bar … could genuinely win".
Target is > 9.0, so one more round on the remaining optional items: Refresh transcripts shown without a session (N1),
disabled buttons look enabled on /baseline (N2), last field readout ("Observed concerns") repeats the headline (N3).

### Round 24 — same critic re-graded iteration 24: 9.0 (held)
N1, N2 fixed; N3 partly (Session notes mix one prose line with field readouts). Critic: above 9 needs a new, equally
strong idea on the coaching page, not more secondary polish. Plan for 25: Session notes fully in prose; and an
evidence map — a to-scale strip of the whole call with numbered evidence dots and a viewport bracket.

### Iteration 25 (built)
New idea on the coaching page — an evidence map: a slim strip beside the transcript (≥1280px) drawing the whole call to
scale: a tick per turn (longer for the customer, primary for the coached line), a numbered dot per piece of evidence
that arrives at the moment its note lands (in step with the reply's badges), and a bracket for the visible part.
Click a tick or dot to jump; pointing at a "based on" badge lights its dot. /baseline Session notes are now prose in one
voice; the timing line is a single muted sentence.

### Round 25 — same critic re-graded iteration 25: 8.9 (from 9.0)
N3 and timing line fixed. Evidence map "costs more than it gives" on a short call: a fourth copy of each number, it
sits beside the notes (at 1920 its dots line up with the wrong notes), the bracket outlines the whole strip and reads as
a second scrollbar, it hangs outside the grid, ticks are low-contrast. Critic: show only on long calls, move it away
from the notes, drop numbers from dots, hide the bracket when the call fits → ~9.1.

### Iteration 26 (built)
Evidence map now earns its place: shown only when the transcript is taller than 1.5 screens, placed left of the
speaker gutter (away from the notes and the scrollbar), colour-only dots (no fourth copy of the numbers), bracket hidden
when the whole call fits, stronger customer ticks. seed.py gained a "long" synthetic call (22 turns) for checking it.
"Goal:" lowercase after the colon.

### Round 26 — same critic re-graded iteration 26: 9.0 (from 8.9)
Design 9.0 · Usability 8.9 · Creativity 9.2 · Content 8.8. EM1–EM5 fixed; the map "has gone from clutter to a real
second idea". Open: map appears mid-reveal because the draft pushes the page past the threshold (L1); a note quote is
truncated with no closing mark (L2); the stand-in model's explanations don't match the long call's quotes (L3, data).

### Iteration 27 (built)
Map threshold measures the transcript rows only, so coaching (the draft, the composer) never changes whether it shows.
Note quotes are never truncated (notes grow; the collision pass keeps spacing). Stand-in model: explanations matched to
each quote, word-boundary rules (no "messages" → next step), next steps before questions, and a reply that answers a
"send me something" request with a verbatim approved fact.

### Round 27 — same critic re-graded iteration 27: 9.1 (from 9.0) — target (> 9.0) reached
Design 9.0 · Usability 9.1 · Creativity 9.2 · Content 9.1. L1–L3 fixed; "the evidence grammar holds across all
surfaces, call lengths, themes and widths". One content nit in the stand-in model's text ("not value" was an inference)
fixed afterwards. Critic: further gains would need ideas beyond the current concept rather than more polish.

## Where it ended
- Fresh critics (rounds 1–12) moved 4.4 → 7.9 and then plateaued at 7.5–7.9 as each new critic set a new bar.
- A single critic re-grading against its own findings (rounds 12–27) moved 7.5 → 9.1.
- Verification gate used every round: console errors, one-flight-at-a-time, blank/sliced frames, per-glyph flight
  registration, header-cut lines at 360–1440, row movement on hover/focus, page shift on sheet open.
