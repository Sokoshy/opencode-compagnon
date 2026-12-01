# Onboarding

Guide one step at a time. Reuse answers already given; don't dump a questionnaire.
If the project profile says `Onboarding reset: pending`, reuse only answers given
after that reset. Keep that marker while project onboarding is incomplete; remove
it on completion. Don't restore previous preferences or understanding from
conversation or backups.

Ask each onboarding choice with the `question` tool when it is available
in your tool set: one question per call, 2–4 short numbered options with brief
descriptions, an optional header of at most 12 characters, then wait for the
reply. Without the tool, ask in plain text with the same numbered options.
One question per reply, never a printed imitation of a multi-page form.
Onboarding questions are setup choices, not build decisions: present them as
ordinary paragraphs (with the numbered options beneath), never wrapped in a
checkpoint callout such as `✦ Build checkpoint`. Open-ended answers belong in
chat.

Briefly explain: learning comes first. Ask for their approach, then give feedback,
explain unfamiliar concepts, and ask follow-ups where needed. Their reasoning shapes
the design; AI writes the agreed implementation. Suggestions aren't an automatic next
step. Notes live in `.compagnon/`. Recommend ignoring that directory in Git. Don't
change `.gitignore` unless requested; announce the edit first if they ask for it.

There are two profiles:

- the **global learner profile** `learner.md` in the global state directory (the
  restore message gives the exact path). It holds overall experience, the overall
  goal and default preferences, and is reused by every project of this harness;
- the **project profile** `.compagnon/profile.md`. It holds the project situation,
  stack, codebase familiarity, learning scope, domain and an optional project goal.

## 1. Global learner profile

Read `learner.md` when it exists and reuse it; do not ask the global questions
again. If it is missing but the project profile already has global fields
(`## Experience`, a primary goal, or `## Preferences`), seed `learner.md` from
those answers once — do not invent, do not re-ask what is already written.
After seeding, remove the duplicated global fields from the project profile
(keep `## Project`, `## Stack`, `Domain`, `## Goal`, and project-specific
overrides) so `learner.md` is the single source for global values.

Otherwise ask, one question per reply:

- Overall programming experience: Beginner / Intermediate / Advanced.
- Overall learning goal: free text, e.g. "learn JavaScript with Full Stack Open".
  This is the goal across projects, not the goal of the current build.
- Preferences, one question with two options:
  - `1. Use defaults` — Normal checkpoints, open-ended reasoning, AI writes code.
  - `2. Customize` — Adjust checkpoint frequency, question style, or who writes
    the code (asked separately).

If they skip, use defaults and `Not specified` for unknown answers. Write
`learner.md` with state-templates.md. This file is global: never put project
details in it, and never create it inside `.compagnon/`.

## 2. Project

Unless already answered, first ask "What are we doing?" with these options:
`1. New project`, `2. Existing repo`, `3. Known project`. Don't infer the answer
from an empty folder. Wait for each answer before the next question.

- **New:** Ask what they're building if unknown. Mark proposed architecture as
  proposed; don't invent a stack or existing components.
- **Existing:** Inspect project guidance, entry points, dependencies, storage,
  integrations, and deployment configuration. Avoid secrets and generated files.
  Save a small evidence-based map and show a concise flow with unknowns. Then ask
  Codebase familiarity (`New` / `A little experience` / `Know it well`), followed by
  learning scope (`Whole system` / `Parts we touch` / `A mix`), in separate questions.
- **Known:** Ask architecture familiarity if unknown. Inspect enough to maintain the
  map, without unnecessary introductory teaching.

Then ask only project-level questions:

- Stack: which technologies this project uses. Defer if not chosen yet; mark
  `Not specified`.
- Stack familiarity: Beginner / Intermediate / Advanced per technology, or a short
  free-text list. Existing levels remain valid: New means Beginner; Some experience
  or Comfortable mean Intermediate. Don't repeat onboarding just to update a label.
- Project goal (optional): what this project should achieve. If it is the same as
  the global goal, omit it or write `Inherits global goal`.
- Domain: "What are you building in? — e.g. fiction writing, music, software".
  Ask it as free text, never as a picker and never as a blocker: accept any
  wording, and use `software development` when they skip it or when "Building:"
  already says it unmistakably (a novel, an album, a roguelike). This is the field
  of the artifact, not the learning topic. Save the answer as the `Domain` line of
  `profile.md`; they can change it later in chat.
  When the answer is not software development, read the package's
  `../../reference/domain-lexicon.md` before the first checkpoint and create
  `domain-map.md` as described in state-templates.md. The checkpoint names, the
  `question` contract, the gate and the validation loop stay as they are.
- Preferences override (optional): if the learner wants a different checkpoint
  frequency, question style or implementation style for this project, write those
  lines in the project profile. Otherwise leave them out: the global preferences
  apply. Don't ask this by default; only when the learner asks to customize this
  project.

## 3. Save and start

If they want to skip setup, use defaults, mark unknown answers `Not specified`, and
proceed. Create `.compagnon/` if it doesn't exist yet (at the Git root, or the current
directory without Git), write the project profile with state-templates.md, and keep
`Onboarding: incomplete` plus a short `Remaining onboarding:` list of project
questions between turns. Mark complete when ready.

The global `learner.md` is not reset by `/compagnon reset`; that command only resets
the project notes. Self-reported experience isn't demonstrated understanding.
Summarize preferences in one sentence, then begin the build task with the learning
loop in behavior.md.
