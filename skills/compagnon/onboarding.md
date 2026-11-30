# Onboarding

Guide one step at a time. Reuse answers already given; don't dump a questionnaire.
If the profile says `Onboarding reset: pending`, reuse only answers given after
that reset. Keep that marker while onboarding is incomplete; remove it on completion.
Don't restore previous preferences or understanding from conversation or backups.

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

## Project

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

## Learner

Ask only what's unknown, one question at a time:

- Programming experience: Beginner / Intermediate / Advanced.
- Stack familiarity: Beginner / Intermediate / Advanced. Defer if
  there is no chosen stack; accept per-technology details in free text.
  Existing levels remain valid: New means Beginner; Some experience or Comfortable
  mean Intermediate. Don't repeat onboarding just to update a label.
- Goal: for a beginner starting a new project, default to understanding the project
  end to end unless they already gave another goal. Say "I'll guide you through
  how this project works end to end as we build it." Record this as a default;
  don't ask them to define a learning or capability goal. They can change it later.
  For other learners, ask about their learning focus only if it isn't already clear.
- Preferences, one question with two options:
  - `1. Use defaults` — Reason through each meaningful decision first; AI writes code.
  - `2. Customize` — Adjust frequency, question style, or who writes the code.

Defaults means Normal checkpoints and open-ended reasoning; finish setup immediately.
Customize asks frequency (Light / Normal / Frequent), reasoning style (Open-ended /
Multiple choice / Mixed), and coding preference (AI writes / A mix / More hands-on),
each as a separate question. Reasoning style doesn't change setup choices. A
longer-term capability goal is optional; don't add a separate question if their goal
already covers it.

One optional question comes after the preferences step — and after the style
questions when they customize: "What are you building in? — e.g. fiction writing,
music, software". Ask it as free text, never as a picker and never as a blocker:
accept any wording, and use `software development` when they skip it or when
"Building:" already says it unmistakably (a novel, an album, a roguelike). Save the
answer as the `Domain` line of `profile.md`; they can change it later in chat.
When the answer is not software development, read the package's
`../../reference/domain-lexicon.md` before the first checkpoint and create
`domain-map.md` as described in state-templates.md. The checkpoint names, the
`question` contract, the gate and the validation loop stay as they are.

If they want to skip setup, use defaults, mark unknown answers `Not specified`, and
proceed. Create `.compagnon/` if it doesn't exist yet (at the Git root, or the current
directory without Git), save the known answers there with state-templates.md, and keep
`Onboarding: incomplete` plus a short Remaining onboarding list between turns. Mark
complete when ready.
Self-reported experience isn't demonstrated understanding. Summarize preferences
in one sentence, then begin the build task with the learning loop in behavior.md.
