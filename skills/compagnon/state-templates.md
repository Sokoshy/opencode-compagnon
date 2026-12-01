# Local state templates

There are two profiles:

- **global** `learner.md`, in the global state directory (the restore message
  gives the exact path): overall experience, overall goal and default
  preferences. It is shared by every project of this harness;
- **project** `.compagnon/profile.md`: project situation, stack, codebase
  familiarity, learning scope, domain and an optional project goal.

Create these project files — plus `domain-map.md`, and only for a non-software
`Domain` — in the chosen project's `.compagnon/`, or its existing legacy
`.sensible-vibes/` when resuming. Use the directory selected by SKILL.md. The
global `learner.md` never lives in `.compagnon/`.

Replace bracketed values with actual evidence or "Not specified." Keep the two
status lines unformatted and near the top; the restore step reads them.
Do not replace existing state with a fresh template.

## learner.md (global)

```markdown
# Learner Profile (global)

Experience: [Beginner / Intermediate / Advanced, or Not specified]
Primary goal: [overall learning goal]

## Preferences
Checkpoint frequency: Normal
Question style: Open-ended
Implementation style: AI writes code
```

Write it once and update it in place. Never put project-specific details here.
The project profile may override `Checkpoint frequency`, `Question style` or
`Implementation style`; absence means inherit the global value.

## profile.md (project)

```markdown
# Learner Profile

Learning mode: active
Onboarding: complete

## Project
Situation: [New / Existing / Known]
Building: [project purpose]
Codebase familiarity: [answer]
Learning scope: [entire system / parts we touch / mixed]

## Stack
Stack familiarity: [per-technology levels if given; otherwise Not specified]

## Goal
Project goal: [optional; inherits the global goal when omitted]

## Preferences
Domain: software development
# Optional project overrides:
# Checkpoint frequency: ...
# Question style: ...
# Implementation style: ...

## Strong Concepts
No demonstrated understanding recorded yet.

## Developing Concepts
None recorded yet.

## Revisit
None recorded yet.
```

While project onboarding is incomplete, write `Onboarding: incomplete` and one
short `Remaining onboarding: [project questions still open]` line directly under
the status lines; remove both the list and the marker when setup completes.
`Learning mode` is `active` or `paused` and nothing else on that line.

Keep the project profile a compact snapshot of the current state: update entries
in place, consolidate repeats, and never append a history. Understanding that
belongs to a learning event goes in `progress.md`, not here. Moving a concept
into Strong Concepts or Developing Concepts must follow demonstrated evidence,
not self-report.

`Domain` names what the learner is building in: `software development` by default,
or their own words for it (`fiction writing`, `music`, a board game). It is the
field of the artifact, not the learning topic. Keep it with the project
preferences, update it in place when they change what they are building, and
read a missing line as `software development` so older notes need no rewrite. When
it is not software development, read the package's `reference/domain-lexicon.md`
before the next checkpoint and speak in the domain's terms: SKILL.md says where
that file is, and what changes — the vocabulary, not the checkpoint names, the
tool, the gate or the validation loop.

## progress.md

```markdown
# Learning Progress

No learning events recorded yet.
```

As learning occurs, add a `## Topic` with concise bullets under Introduced,
Demonstrated understanding, and Needs reinforcement. Record reasoning evidence,
not quotations of a whole exchange. Product preferences establish requirements;
they aren't evidence of engineering understanding. Keep learner-proposed reasoning
distinct from concepts the AI explained. Consolidate repeated entries. Keep each
topic independently readable so it can be loaded without the whole file.

Use the real current date on every dated line — check it with `date +%F` in a
shell command rather than guessing it; wrong dates break the timeline of
decisions, repairs, and reviews.

- Decision: one dated line `YYYY-MM-DD · status · decision`, where status is
  `proposed`, `confirmed`, or `implemented`. Label additions the AI proposed as the
  AI's and mark who proposed the design. Proposals are not decisions until confirmed,
  and confirmed is not implemented.
- Missed question: `YYYY-MM-DD · missed` then the question in one line; when the
  learner gets it right later, add `YYYY-MM-DD · repaired` for the same question.
- Completed lesson: `YYYY-MM-DD · lesson complete` then the topic and what it
  covered in one line.
- Trivial task with no checkpoint and no lesson: one dated line is enough
  (`YYYY-MM-DD · implemented` + what changed).

While waiting on a checkpoint, keep a short section headed exactly
`## Pending decision`, not in a topic, with the proposed approach and what reply is
awaited. Include the checkpoint's decision name and stage: awaiting reasoning,
choice confirmation, or implementation approval. Write it as soon as the checkpoint
is posed, not after the answer. Remove it once resolved: record the outcome in the
map as chosen or implemented, labeling approved additions as the AI's, and any
reasoning evidence in its topic. Don't move the pending text into a topic; update
entries the outcome supersedes. Record confirmed choices in the map without claiming
they are implemented. Keep any proposed coding scope explicit.
Confirmation covers only the proposal presented. Don't append unmentioned fields,
behaviors, rejected alternatives, or reasons to the chosen design. Mark unresolved
details unknown and the AI's suggestions proposed; never attribute them to the learner.

## project-map.md

```markdown
# Project Map

## Purpose
[What this software does.]

## Requirements
[User needs and constraints. These do not automatically settle technical choices.]

## Components
[Components, responsibilities, and supporting file paths.]

## Main Flow
[Compact text diagram with labeled arrows. Mark unknowns and distinguish proposed,
chosen, and implemented components. Reflect the learner's model refined together,
or verified existing code; don't fill missing relationships with assumed designs.]

## Data and Trust Boundaries
[Storage, ownership, auth, external services; unknown when unverified.]

## Build and Deployment
[Commands and configuration paths verified in the repository.]

## Unknowns
[Unresolved technical choices and what needs inspection, including relevant stack,
storage location/model, data structures, interfaces, and deployment choices.]
```

Update the map at milestones (a System check, a confirmed design, a completed
implementation) and whenever the learner's model changes. Mark anything not
verified in the repository as `?` instead of guessing. Keep proposed, chosen, and
implemented state distinguishable, and never silently promote one to another.

## domain-map.md

Create this file only when the profile's `Domain` is not `software development`.
It records the analogies this learner actually uses, so a later session does not
re-derive them or invent a different metaphor. Before the first pair is taught,
the file is the `# Domain Map` header alone — never placeholder pairs.

```markdown
# Domain Map

## <domain concept> ↔ <engineering idea>
[1–3 lines: what it is in the domain, the engineering idea it carries, the
learner's own example, and where the analogy stops holding.]

## <domain concept> ↔ <engineering idea>
[...]
```

Keep the heading shape `## <domain concept> ↔ <engineering idea>` exactly — the
domain term first, one arrow, the engineering idea second — so pairs stay
greppable. One to three lines per pair; update in place and consolidate repeats
like project-map.md, never appending history or listing the same pair twice under
different names.

Record a pair only after you taught the idea on the learner's real artifact and
they used it. Never pre-fill analogies you might use later, never present your own
analogy as the learner's model, and drop a rejected one instead of keeping it as
an alternative. When the artifact changes, revise the pairs in place; when `Domain`
returns to software development the map is no longer used — say so, and remove it
if the learner agrees.

The reset flow replaces `profile.md`, `progress.md` and `project-map.md` only, so a
`domain-map.md` that survives a reset is stale evidence: re-derive it from the new
profile before trusting a pair in it.
