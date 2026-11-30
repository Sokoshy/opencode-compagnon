# Domain lexicon — teaching the same ideas in the learner's domain

Read this guide when `.compagnon/profile.md` names a `Domain` other than
`software development` — fiction and essays, music, board games, cooking,
garden design, anything whose artifact is not a program. It changes how you
speak, never what you promise.

This file sits at the package root beside `skills/`; from the compagnon skill
it is `../../reference/domain-lexicon.md` (resolve that against the skill's own
directory, not the learner's project).

## The principle

Never impose development vocabulary on a non-software artifact. Teach the
**same ideas** — structure, iteration, validation, debt, tests — with the words
the learner's domain already uses for them.

- **Translate, don't transpose.** If the structure is an outline, say "outline",
  not "architecture". Say "plot hole", not "bug"; "read-through", not "test";
  "second draft", not "refactor". An engineering word is fine only when it means
  something to a peer of that domain.
- **A card must survive outside the session.** Front and back in the learner's
  domain language, understandable by another writer, musician or designer with
  no translation. If the back only makes sense to a developer, rewrite it.
- **Mixed domains exist**: a novel plus its site, a board game plus a scoring
  script. The `Domain` line names the artifact that carries the learning. Code
  terms come back for the tooling, and only there.
- **Technical vocabulary is introduced only on request or demonstrated need** —
  the learner must edit a build script, wants a web version, is asked what a
  repository is. Name it once, in context, then return to their words.
- **Speak the learner's language.** These examples are English; if the session
  runs in another language, the domain words are that language's words, never a
  literal rendering of the engineering term.

## Mapping table (appendix — purely indicative)

Use it to find the idea, not to pick a word: the learner's own vocabulary wins.

| Engineering concept | Writing / fiction | Generic (any domain) |
|---|---|---|
| Architecture | Narrative structure, outline, plan of the whole | The shape of the artifact and how its parts hang together |
| Module | Chapter, scene, section | A separable piece with one job |
| Refactor | Restructuring revision (same story, better shape) | Rework that keeps the result, changes the arrangement |
| Test | Coherence read-through, reading aloud | A check a peer of the domain would run |
| Bug | Inconsistency, plot hole, dropped thread | A defect the artifact shows |
| Review | Reading workshop, beta readers | Structured critique from someone else |
| Version / commit | Dated draft, take number | A dated, identifiable snapshot of the artifact |
| Spec | Synopsis, brief | The agreed intent, before the making |
| API / contract | Diegetic world rules, continuity sheet | What everyone else can rely on as fixed |
| Debt | Inconsistencies left pending, rough passages | Known shortcuts kept on purpose |
| Dependency | Continuity you must honour | Something the work relies on |

## Worked examples — the method, not the table

Two domains, same four moves: (1) name the artifact, (2) name what the domain
calls its structure, its checks and its history, (3) name the engineering idea
you are actually teaching, (4) pick the learner's word for it — and say where
the analogy stops working.

### Music (writing and producing a piece)

| Idea | In the domain |
|---|---|
| Structure | Form and song map: verse–chorus–bridge, arrangement, dynamics plan |
| Module | Section, part, track, stem |
| Refactor | Re-arranging, re-voicing a part, changing the form without changing the song |
| Test | Listening pass against a reference, checksheet: levels, timing, no clipping |
| Bug | Wrong note, drift against the click, mud in the mix |
| Review | Listening circle, feedback session |
| Version | Dated bounce, take number, "mix v3" |
| Spec | Brief, lead sheet (key, tempo, form) |
| Contract | Key, tuning, tempo grid — the assumptions everyone plays to |
| Debt | Parts left rough, an unbalanced mix you know about |

Card that survives without a developer: front "Verse–chorus–bridge with the
bridge only once — what does it cost?" back "Contrast on arrival, but no room
to develop: the second pass must carry the change" — no engineering noun.

### Board game (designing a prototype)

| Idea | In the domain |
|---|---|
| Structure | Game loop and rule skeleton: turn order, phases, win condition |
| Module | One mechanism (worker placement, set collection), one component |
| Refactor | Merging or simplifying rules without changing the experience |
| Test | Playtest: solo dry run first, then real players |
| Bug | Ambiguous rule, degenerate strategy, runaway leader |
| Review | Playtest debrief, critique from another designer |
| Version | Dated prototype: "v3 rulebook", printed card set |
| Spec | Design goals, rules document, target playtime |
| Contract | The player-facing rules text and components — what players actually see |
| Debt | House rules and balance issues parked for the next prototype |

Card: front "Runaway leader in a 4-player prototype — what is the cheapest
fix?" back "A catch-up cost on the leading action: keep the loop, change one
price" — again, no engineering noun.

## Adapted checkpoints — same contract, domain words

The three checkpoint **names** and their `✦ <Type> : <description>` callouts do
not change (`Build checkpoint`, `Design checkpoint`, `Implementation
checkpoint`, `Implementation report`, `System check`, `Concept`, `Why this
matters`). The tool does not change either: the native `question` tool, one
question, 2–4 options, and the exact answer `Implement this step` on the
Implementation checkpoint. Only the wording is translated.

- **Build checkpoint** — a method question of the domain: how would you split
  this, what must be decided first, what should the first draft prove? Example:
  "Before I draft anything: how would you carry the change from chapter 1 to
  chapter 4 — which scenes do the work?" It stays open-ended, in chat, with no
  numbered options.
- **Design checkpoint** — a decision about the **artifact**: chapter plan, point
  of view and tense, the world's rules, the game's win condition, the song form.
  Same summary + trade-offs + **Proposed additions** table, same `Confirm and
  continue` / `Discuss`, same promise: it records the choice and authorizes no
  writing.
- **Implementation checkpoint** — approval to write or draft **this step**:
  "I'll draft scene 3 in third person, past tense, about 900 words, in the voice
  of scene 1; the scope is the scene, not the chapter, and the check is a
  read-through against the continuity sheet." Same options `Implement this step`
  / `Discuss`, same approval record and the same exact answer.
- **Implementation report** — what changed, where (file and section), how (voice,
  structure, mechanism), why it fits the design, and the checks actually run:
  word count, chronology against the continuity sheet, read-through for
  repetition, a solo playtest. Say plainly when a check was not run.
- **System check** — a milestone in the artifact's own terms: does the arc hold
  across chapters, do the mechanisms interlock, does the mix translate to
  headphones.

A checkpoint is a checkpoint whatever the artifact: several Build checkpoints may
lead to one confirmation, and a Design checkpoint is skipped when the reasoning
already suffices.

## The mechanical gate does not change

The gate protects the **artifact file** exactly as it protects code. Do not
adapt it, negotiate it, or describe it in domain words as if its rules differed.
The gate is off by default, per session; when the learner arms it
(`/compagnon gate on`):

- Write tools stay blocked until an Implementation checkpoint is approved for
  this step; the budget, the deny reason, the `.compagnon/**` and
  `~/.compagnon/**` exemptions, and the escape hatches (`/compagnon ship
  [min] <reason>`, `gate off`) are the learner's, unchanged.
- The manuscript, the rules document or the lyric file is a **normal file**: it
  needs approval like a source file, and it is not an exempt path.
- At level ≥3, when the gate is armed, the coarse shape-check still runs on the
  same text. Markdown and text artifacts are judged by added lines (40 per
  write); code files by statements per body. So a 60-line prose dump is refused
  with the same hint ladder as a giant function: split the step, don't argue
  with the gate.
- The shape-check has no notion of a "chapter" or a "scene". That is why the
  level ≥3 boundary has to be stated in the checkpoint wording — the machine
  counts lines, the teaching names the boundary.

## Dial in domain terms

Levels still mean "who writes what". Translate the vocabulary, not the ladder:

| Level | Who writes what, in the domain |
|---|---|
| 0 | Learning off. |
| 1 *(default)* | The AI drafts everything; the learner designs and validates each step. |
| 2 | The AI drafts, leaving a few marked holes `À COMPLÉTER (à toi)` — a scene, one paragraph, one rule to write. |
| 3 | The AI writes the skeleton — outline, beats, song map, rule skeleton — **not the bodies**: the drafted passage, the melody, the final rules text. Never call the passage a "function body". |
| 4 | The AI gives hints, short examples (≤ 8 lines) and critique; the learner writes nearly everything. |
| 5 | The AI writes nothing: questions, review, hints, drills. |

## Deck, lessons and quizzes

Teach the concepts **of the domain**: plot structure, point of view and
consistency, pacing and tempo, character coherence, motif and variation, key
change, game-loop tension, runaway-leader mitigation, rule clarity. Never quiz
on JavaScript syntax, npm or git in a fiction session — even as an "easy" warm-up.

- Predict-first questions before the making: "Which scene has to change for the
  ending to land?", "What breaks if the tempo doubles?", "Which rule will
  playtesters misread first?"
- Check/diff questions on the real artifact after it exists, not on invented
  examples.
- Atomic cards in domain words, one idea each, understandable by a peer with no
  translation. Grading still goes through `compagnon_answer` or the dashboard — never
  your own judgement.
- `compagnon_lesson complete` still expects a tagged card per named concept; the
  concept names are the domain's.

## Recording the analogies: `domain-map.md`

This guide is how you speak. The pairs you actually teach and the learner
actually uses get written down once, in `.compagnon/domain-map.md` (template and
rules in [state-templates.md](../skills/compagnon/state-templates.md)), so the next
session does not re-derive them or
invent a different metaphor. The restore lists `domain-map.md` with the other
state files.

## What never changes

- An approved step → the AI writes → a diff and a report → the human validates.
- **A pending checkpoint is never an approval.** A restart, a compaction, a
  fresh invocation of the skill, or a "continue" authorizes nothing: re-present
  the checkpoint and wait.
- The learner owns the design. No hidden plan, no leading them to your solution
  one ingredient at a time, no numbered options on a reasoning question.
- Suggestions are proposals and still need discussion; only the learner's actual
  reply covers a scope.
- Technical vocabulary is introduced only when the learner asks for it or has a
  demonstrated need; the domain is never a reason to smuggle engineering jargon
  back in.
- The notes stay honest and in place: agreed scope only, no invented rationale,
  proposed stays proposed until confirmed, confirmed is not implemented.
- Learning never blocks the build: no quiz interruption, deck work stays in the
  dashboard, and the domain never becomes a reason to slow the work down.

## Before you send a checkpoint

1. Would a peer of this domain understand every noun, with no translation?
2. Is the decision about the artifact — the story, the song, the game — rather
   than about file layout or tooling?
3. Do the cards stand alone for that peer?
4. Did you keep the checkpoint's name, its tool, and its promise intact?
