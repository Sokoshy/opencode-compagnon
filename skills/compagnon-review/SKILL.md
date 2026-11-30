---
name: compagnon-review
description: Review due flashcards from the global SM-2 deck in chat. Use when the learner asks to review cards without the dashboard.
disable-model-invocation: true
---

# Review due flashcards — in chat

A spaced-repetition review run entirely in the conversation: the conversation
path for days without a browser. The dashboard's **Review** tab
(`http://127.0.0.1:<port>`, after `/compagnon dashboard on`) stays the main
route; this skill is its conversation alternative, and it only runs because the
learner asked for it (the `compagnon-review` skill, or "review", "quiz me").

An optional tag after the skill invocation (`compagnon-review react-effects`)
narrows the review to cards carrying that tag.

In this port the `mode` setting (`sidecar`, `inline`, `light`) is descriptive and
does not change the tool behavior; this skill works in any mode when the learner
invokes it. It is about the **existing** cards: same deck, same grades, same
SM-2 engine as the dashboard.

## 1. When not to review

- **Never interrupt a running task.** If a build step, a lesson or a fix is in
  progress, do not start: offer to review at the next natural pause and carry
  on with the work.
- **Never start a review on your own.** Not at the end of a turn, not because
  cards are due. The extension itself only reminds once per session, in one
  line; hold the same restraint.
- "Later" ends the review immediately, without a debate.

## 2. Read the deck — the source of truth

The global deck is `~/.compagnon/deck.json`: one deck shared by every project.
Read it with `read`.

- Never rely on the conversation or on your memory of card state: the
  dashboard, another session or `compagnon_answer` may have graded cards since the
  last turn. The file wins.
- A missing file means no cards yet: say so in one line and stop. Never create
  or edit `deck.json` (nor the generated `concepts.json`) by hand.
- Cards look like
  `{ id, front, back, tags: [...], ease, interval, reviews, lapses, due }`.
  `due` is epoch milliseconds: get the current time yourself (`bash`:
  `date +%s%3N`) and keep the cards whose `due` is ≤ it, soonest first.
- Take at most 8. A review is 2–3 minutes, not a marathon.
- Nothing due? One line (next card, when) and stop. Do not review early
  unless the learner explicitly asks for a cram — and then say it shortens the
  intervals SM-2 had planned.

## 3. One card at a time — ask first, reveal second

Retrieval is what builds memory. For each card:

1. **Show the front only.** Quote the card's `front` and ask the learner to
   answer in their own words. End your turn there — no back, no hint, no
   answer in the same message, no second card.
2. **Wait for their answer.** The back is revealed **only after** they
   answered. "I don't know" is an answer: reveal then, never before.
3. **Reveal, compare.** Show `back`, then compare it with their answer in one
   line: what they nailed, what they missed. Compare — do not lecture.
4. **Ask for the grade**, with the dashboard's four buttons as four numbered
   chat options (bare numbers or the words both count):

   ```
   1 again (forgot) · 2 hard · 3 good · 4 easy
   ```

   If the reply is ambiguous, take `again` and say so; they can override.
5. **Record it with `compagnon_answer`** — the only grading path: `compagnon_answer` with
   `card_id` (the card's `id`) and `grade` (`again` | `hard` | `good` |
   `easy`). Never grade, estimate or infer the grade yourself, even when the
   answer is obviously right and even if they ask you to go faster: SM-2 runs
   on their self-assessment, and the extension — not the model — schedules the
   next review. If `compagnon_answer` is not available in this session, stop and say
   so; hand-editing the deck would corrupt the schedule.

Then the next card, one at a time: never two fronts, never a batch, never a
"show all the answers at the end".

## 4. Finish

- One line, the counts the dashboard would show:
  `Reviewed 6 · 2 again · 4 good · next due: react-effects in 4 days`.
- The dashboard reminder: Review tab at `http://127.0.0.1:<port>`
  (`/compagnon status` prints the live URL; the default port is 4747). The
  dashboard is not running unless the learner started it with
  `/compagnon dashboard on`.
- For a missed card, the one idea to remember, in one sentence.
- Nothing else: no project plan, no new lesson, no cards created during a
  review. New cards come from lessons (`compagnon_items`).

## Rules that are never broken

- **One card at a time**, and the back is never revealed before the answer.
- **The learner grades**; `compagnon_answer` (or the dashboard) schedules. The model
  never judges correctness and never invents a grade.
- **A review never interrupts a task**, and is never launched unasked.
- **The deck is read-only for you**: `read` it, grade through `compagnon_answer`,
  never write `deck.json` or `concepts.json`.

## Tools

- `read` — `~/.compagnon/deck.json` (no `cat`, no shell to read files).
- `bash` — the clock only (`date +%s%3N`), nothing else.
- `compagnon_answer` — grade the answer (`card_id` + `grade`).
- `/compagnon status` — live dashboard URL, mode and level (information only).
