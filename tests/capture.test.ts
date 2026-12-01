/**
 * Proactive capture (`extensions/capture.ts`) + the shaky line of the restore
 * message (`extensions/restore.ts`) — doc/09 §capture.ts, doc/10 §Phase 4,
 * doc/03 §Restore, doc/06 §concepts.json.
 *
 * What is covered:
 *  - `collectMutations`: only successful `write`/`edit`/`replace`/
 *    `replace_match`/`insert`/`copy`/`move` results, path read from the
 *    RESULT (summary line, bare filename after a verb, diff header, absolute
 *    or relative), code/diff bodies ignored, exact duplicates collapsed;
 *  - `flushCapture`: one `activity` entry per mutation (kind `"mutation"`,
 *    5000-entry cap), presented quizzes marked `seen` while staying OPEN
 *    (`attempts` untouched), `stepApprovedAt` on the newest LIVE lesson only,
 *    a deck with no live lesson still logging activity, an atomic save with
 *    no temp file left behind, a corrupt deck quarantined without a crash,
 *    and a failed save returning the zeroed result instead of throwing;
 *  - `captureNote`: `null` on a quiet turn, the dated mechanical format,
 *    three paths at most;
 *  - `readShakyConcepts`/`buildRestoreMessage`: `concepts.json` first
 *    (shaky only, max 5, worst first-try first, `null` last), derivation from
 *    the deck when the file is absent, omission on any error, an injectable
 *    list for callers/tests, and the phase-1 pointers unchanged.
 *
 * Every test works in `fs.mkdtempSync(...)` AND points `$HOME` at a temp
 * directory: the real `~/.compagnon/` is never read nor written.
 *
 * Run: `node --test tests/capture.test.ts`
 */

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MUTATION_ACTIVITY_KIND,
  captureNote,
  collectMutations,
  flushCapture,
  mergeBuildLog,
} from "../src/capture.ts";
import type { CaptureInput } from "../src/capture.ts";
import {
  SHAKY_CONCEPTS_LIMIT,
  buildRestoreMessage,
  readShakyConcepts,
  shakyConceptsLine,
} from "../src/restore.ts";
import { hasPendingDecision } from "../src/state.ts";
import {
  DECK_VERSION,
  addItems,
  answerQuiz,
  conceptsFilePath,
  createLesson,
  deckFilePath,
  saveDeck,
} from "../src/deck.ts";
import type { DeckData, Lesson, Quiz } from "../src/deck.ts";

const SKILL_DIR = "/pkg/skills/compagnon";

/** Fresh temp deck directory, removed after the test. */
function tempDeck(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-capture-case-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Fresh temp `$HOME` (os.homedir() honours it on POSIX), restored after. */
function tempHome(t: TestContext): string {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-capture-home-")));
  const previous = process.env.HOME;
  const previousHomedir = os.homedir;
  process.env.HOME = home;
  os.homedir = () => home;
  t.after(() => {
    os.homedir = previousHomedir;
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

// ---------------------------------------------------------------------------
// Fixtures (hand-built, so updatedAt/status are exact)
// ---------------------------------------------------------------------------

function lessonFixture(id: string, over: Partial<Lesson> = {}): Lesson {
  return {
    id,
    title: `Lesson ${id}`,
    goal: "",
    critique: "",
    tags: [],
    project: "proj",
    status: "live",
    createdAt: 1,
    completedAt: null,
    updatedAt: 1,
    summary: "",
    changes: [],
    concepts: [],
    notes: [],
    ...over,
  };
}

function quizFixture(id: string, over: Partial<Quiz> = {}): Quiz {
  return {
    id,
    lessonId: "lesson_a",
    kind: "check",
    question: `question ${id}`,
    options: ["a", "b"],
    answerIndex: 0,
    explanation: "",
    tags: ["concept"],
    createdAt: 1,
    attempts: [],
    ...over,
  };
}

function deckFixture(lessons: Lesson[] = [], quizzes: Quiz[] = []): DeckData {
  return { version: DECK_VERSION, lessons, cards: [], quizzes, activity: [] };
}

/** Deck as written on disk (bypasses deck.ts's field-by-field repair). */
function rawDeck(dir: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(deckFilePath(dir), "utf8")) as Record<string, unknown>;
}

/** A CaptureInput with the quiet fields defaulted. */
function captureInput(over: Partial<CaptureInput> = {}): CaptureInput {
  return { mutations: [], presentedQuizIds: [], validated: false, ...over };
}

// ===========================================================================
// collectMutations — tool filter, path extraction, dedupe
// ===========================================================================

test("collectMutations: only successful write-like tools become mutations", () => {
  const mutations = collectMutations([
    { toolName: "write", text: "Successfully wrote to /tmp/project/src/a.ts" },
    { toolName: "edit", text: "Successfully replaced 2 block(s) in src/b.ts." },
    { toolName: "replace", text: "Replaced lines 3-5 of src/app/main.js" },
    { toolName: "replace_match", text: "Successfully replaced 1 occurrence in src/c.ts" },
    { toolName: "insert", text: "Inserted 3 lines in notes.md" },
    { toolName: "copy", text: "Copied src/from.ts to src/to.ts" },
    { toolName: "move", text: "Moved src/x.ts to src/y.ts" },
    // Never mutations:
    { toolName: "read", text: "Successfully wrote to src/ignored.ts" },
    { toolName: "bash", text: "echo hi > src/ignored.ts" },
    { toolName: "grep", text: "src/ignored.ts:3" },
    { toolName: "write", isError: true, text: "Successfully wrote to src/failed.ts" },
  ]);
  assert.deepEqual(
    mutations.map((m) => [m.tool, m.path, m.ok]),
    [
      ["write", "/tmp/project/src/a.ts", true],
      ["edit", "src/b.ts", true],
      ["replace", "src/app/main.js", true],
      ["replace_match", "src/c.ts", true],
      ["insert", "notes.md", true],
      ["copy", "src/from.ts", true],
      ["move", "src/x.ts", true],
    ],
  );
});

test("collectMutations: exact duplicates collapse, two tools on one file do not", () => {
  const duplicate = { toolName: "write", text: "Successfully wrote to src/app.ts" };
  const mutations = collectMutations([
    duplicate,
    duplicate,
    { toolName: "edit", text: "Successfully replaced 1 block(s) in src/app.ts." },
  ]);
  assert.deepEqual(
    mutations.map((m) => `${m.tool}:${m.path}`),
    ["write:src/app.ts", "edit:src/app.ts"],
    "a retried result counts once; write then edit are two real mutations",
  );
});

test("collectMutations: the first line with a path wins; code bodies are ignored", () => {
  assert.equal(
    collectMutations([{ toolName: "write", text: "Successfully wrote to /real/first.ts\nlater: src/second.ts" }])[0].path,
    "/real/first.ts",
  );
  const afterDiff = collectMutations([
    {
      toolName: "edit",
      text: "+ import x from \"./hidden.ts\";\n+ const y = () => 1;\nSuccessfully replaced 2 block(s) in /abs/real.ts.",
    },
  ]);
  assert.equal(afterDiff[0].path, "/abs/real.ts", "a diff body must not name the file");
  const header = collectMutations([{ toolName: "edit", text: "+++ b/src/foo.tsx\n@@ -1 +1 @@" }]);
  assert.equal(header[0].path, "src/foo.tsx", "a unified diff header carries the path");
});

test("collectMutations: no recognizable path still records the mutation", () => {
  const mutations = collectMutations([
    { toolName: "edit", text: "Successfully edited notes" },
    { toolName: "replace", text: "Successfully replaced e.g. the config" },
    { toolName: "insert", text: "" },
  ]);
  assert.deepEqual(mutations, [
    { tool: "edit", path: "", ok: true },
    { tool: "replace", path: "", ok: true },
    { tool: "insert", path: "", ok: true },
  ]);
});

test("collectMutations: junk input is tolerated, never throws", () => {
  assert.deepEqual(collectMutations([]), []);
  assert.deepEqual(collectMutations(null as unknown as []), []);
  const mutations = collectMutations([
    null as unknown as { toolName: string; text: string },
    { toolName: " Write ", text: "Successfully wrote to src/spaced.ts" },
    { toolName: "write", text: null as unknown as string },
  ]);
  assert.deepEqual(mutations, [
    { tool: "write", path: "src/spaced.ts", ok: true },
    { tool: "write", path: "", ok: true },
  ]);
});

// ===========================================================================
// flushCapture — activity, quiz seen, step approval, atomic save
// ===========================================================================

test("flushCapture: one mutation activity entry per file, dated in UTC", (t) => {
  const dir = tempDeck(t);
  saveDeck(deckFixture([lessonFixture("lesson_a")], [quizFixture("quiz_a")]), dir);
  const now = Date.UTC(2026, 0, 2, 23, 30); // still Jan 2 in UTC
  const result = flushCapture(
    dir,
    captureInput({
      now,
      mutations: [
        { tool: "write", path: "src/a.ts", ok: true },
        { tool: "edit", path: "src/b.ts", ok: true },
      ],
    }),
  );
  assert.deepEqual(result, { recorded: 2, quizSeen: [], lessonTouched: null });
  const deck = rawDeck(dir) as { activity: { at: number; day: string; kind: string }[] };
  assert.equal(deck.activity.length, 2);
  assert.deepEqual(
    deck.activity.map((a) => [a.at, a.day, a.kind]),
    [
      [now, "2026-01-02", MUTATION_ACTIVITY_KIND],
      [now, "2026-01-02", MUTATION_ACTIVITY_KIND],
    ],
  );
});

test("flushCapture: presented quizzes are seen but stay open", (t) => {
  const dir = tempDeck(t);
  saveDeck(
    deckFixture(
      [lessonFixture("lesson_a")],
      [
        quizFixture("quiz_open"),
        quizFixture("quiz_answered", {
          attempts: [{ at: 5, chosen: 0, correct: true, source: "agent", reported: true }],
        }),
      ],
    ),
    dir,
  );
  const result = flushCapture(
    dir,
    captureInput({ presentedQuizIds: ["quiz_open", "quiz_unknown", "quiz_open"], now: 1234 }),
  );
  assert.deepEqual(result, { recorded: 0, quizSeen: ["quiz_open"], lessonTouched: null });
  const deck = rawDeck(dir) as { quizzes: Record<string, unknown>[] };
  const open = deck.quizzes.find((q) => q.id === "quiz_open") as Record<string, unknown>;
  const answered = deck.quizzes.find((q) => q.id === "quiz_answered") as Record<string, unknown>;
  assert.equal(open.seen, true);
  assert.deepEqual(open.attempts, [], "seen is not answered: the quiz stays open");
  assert.equal(answered.seen, undefined, "an id that was not presented is untouched");
  assert.equal((answered.attempts as unknown[]).length, 1);
});

test("flushCapture: approval stamps the newest LIVE lesson only", (t) => {
  const dir = tempDeck(t);
  saveDeck(
    deckFixture([
      lessonFixture("lesson_old", { updatedAt: 10 }),
      lessonFixture("lesson_new", { updatedAt: 20 }),
      lessonFixture("lesson_done", { status: "done", updatedAt: 30, completedAt: 30 }),
    ]),
    dir,
  );
  const now = 987654321;
  const result = flushCapture(dir, captureInput({ validated: true, now }));
  assert.deepEqual(result, { recorded: 0, quizSeen: [], lessonTouched: "lesson_new" });
  const deck = rawDeck(dir) as { lessons: Record<string, unknown>[] };
  const byId = new Map(deck.lessons.map((lesson) => [lesson.id, lesson]));
  assert.equal(byId.get("lesson_new")?.stepApprovedAt, now);
  assert.equal(byId.get("lesson_old")?.stepApprovedAt, undefined);
  assert.equal(byId.get("lesson_done")?.stepApprovedAt, undefined, "a finished lesson is not live");
});

test("flushCapture: approval only stamps the live lesson of the given project", (t) => {
  const dir = tempDeck(t);
  saveDeck(
    deckFixture([
      lessonFixture("lesson_a", { project: "alpha", updatedAt: 10 }),
      lessonFixture("lesson_b", { project: "beta", updatedAt: 20 }),
    ]),
    dir,
  );
  const now = 123456789;
  const result = flushCapture(dir, captureInput({ validated: true, project: "alpha", now }));
  assert.deepEqual(result, { recorded: 0, quizSeen: [], lessonTouched: "lesson_a" });
  const deck = rawDeck(dir) as { lessons: Record<string, unknown>[] };
  const byId = new Map(deck.lessons.map((lesson) => [lesson.id, lesson]));
  assert.equal(byId.get("lesson_a")?.stepApprovedAt, now);
  assert.equal(byId.get("lesson_b")?.stepApprovedAt, undefined, "another project's lesson is untouched");
});

test("flushCapture: no validation, no stepApprovedAt", (t) => {
  const dir = tempDeck(t);
  saveDeck(deckFixture([lessonFixture("lesson_a")]), dir);
  const result = flushCapture(dir, captureInput({ mutations: [{ tool: "write", path: "src/a.ts", ok: true }] }));
  assert.equal(result.lessonTouched, null);
  const deck = rawDeck(dir) as { lessons: Record<string, unknown>[] };
  assert.equal(deck.lessons[0].stepApprovedAt, undefined);
});

test("flushCapture: a deck without a live lesson still logs mutations", (t) => {
  const dir = tempDeck(t);
  saveDeck(deckFixture([lessonFixture("lesson_done", { status: "done", completedAt: 5 })]), dir);
  const result = flushCapture(
    dir,
    captureInput({
      mutations: [{ tool: "edit", path: "src/a.ts", ok: true }],
      validated: true,
      presentedQuizIds: ["quiz_missing"],
    }),
  );
  assert.deepEqual(result, { recorded: 1, quizSeen: [], lessonTouched: null });
  const deck = rawDeck(dir) as { activity: { kind: string }[]; lessons: Record<string, unknown>[] };
  assert.deepEqual(deck.activity.map((a) => a.kind), [MUTATION_ACTIVITY_KIND]);
  assert.equal(deck.lessons[0].stepApprovedAt, undefined);
});

test("flushCapture: the save is atomic and leaves no temp file", (t) => {
  const dir = tempDeck(t);
  saveDeck(deckFixture([lessonFixture("lesson_a")]), dir);
  flushCapture(dir, captureInput({ mutations: [{ tool: "write", path: "src/a.ts", ok: true }] }));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["deck.json"], "no .tmp file survives a flush");
  const text = fs.readFileSync(deckFilePath(dir), "utf8");
  assert.ok(text.endsWith("\n"), "the deck file is a complete JSON document");
  assert.ok(Array.isArray((JSON.parse(text) as { activity: unknown }).activity));
});

test("flushCapture: a quiet turn never rewrites the deck", (t) => {
  const dir = tempDeck(t);
  saveDeck(deckFixture([lessonFixture("lesson_a")], [quizFixture("quiz_a")]), dir);
  const before = fs.readFileSync(deckFilePath(dir), "utf8");
  const result = flushCapture(dir, captureInput());
  assert.deepEqual(result, { recorded: 0, quizSeen: [], lessonTouched: null });
  assert.equal(fs.readFileSync(deckFilePath(dir), "utf8"), before, "a no-op flush is a real no-op");
});

test("flushCapture: a corrupt deck is quarantined, then rebuilt without a crash", (t) => {
  const dir = tempDeck(t);
  fs.writeFileSync(deckFilePath(dir), "{ not json", "utf8");
  const result = flushCapture(
    dir,
    captureInput({ mutations: [{ tool: "write", path: "src/a.ts", ok: true }] }),
  );
  assert.deepEqual(result, { recorded: 1, quizSeen: [], lessonTouched: null });
  assert.equal(fs.readFileSync(`${deckFilePath(dir)}.bak`, "utf8"), "{ not json");
  const deck = rawDeck(dir) as { activity: { kind: string }[] };
  assert.deepEqual(deck.activity.map((a) => a.kind), [MUTATION_ACTIVITY_KIND]);
});

test("flushCapture: a failed save returns the zeroed result, never throws", (t) => {
  const parent = tempDeck(t);
  const blocked = path.join(parent, "not-a-directory");
  fs.writeFileSync(blocked, "a file where the deck directory should be\n", "utf8");
  const result = flushCapture(
    blocked,
    captureInput({ mutations: [{ tool: "write", path: "src/a.ts", ok: true }], validated: true }),
  );
  assert.deepEqual(result, { recorded: 0, quizSeen: [], lessonTouched: null, ok: false });
  assert.equal(fs.readFileSync(blocked, "utf8"), "a file where the deck directory should be\n");
});

test("flushCapture: a broken input object is a no-op, not a throw", (t) => {
  const dir = tempDeck(t);
  const broken = null as unknown as CaptureInput;
  assert.deepEqual(flushCapture(dir, broken), { recorded: 0, quizSeen: [], lessonTouched: null, ok: false });
  assert.equal(fs.existsSync(deckFilePath(dir)), false, "nothing was written");
});

test("flushCapture: activity keeps deck.ts's 5000-entry cap", (t) => {
  const dir = tempDeck(t);
  const activity = Array.from({ length: 5000 }, (_, i) => ({ at: i, day: "2026-01-01", kind: "review" }));
  saveDeck({ ...deckFixture([lessonFixture("lesson_a")]), activity }, dir);
  const result = flushCapture(
    dir,
    captureInput({
      now: 5001,
      mutations: [
        { tool: "write", path: "src/a.ts", ok: true },
        { tool: "edit", path: "src/b.ts", ok: true },
      ],
    }),
  );
  assert.equal(result.recorded, 2);
  const deck = rawDeck(dir) as { activity: { kind: string; at: number }[] };
  assert.equal(deck.activity.length, 5000);
  assert.deepEqual(
    deck.activity.slice(-2).map((a) => [a.kind, a.at]),
    [
      [MUTATION_ACTIVITY_KIND, 5001],
      [MUTATION_ACTIVITY_KIND, 5001],
    ],
    "the two new events evict the two oldest ones",
  );
});

// ===========================================================================
// captureNote — the optional progress.md line
// ===========================================================================

test("captureNote: null on a quiet turn, dated format otherwise", () => {
  assert.equal(captureNote([]), null);
  assert.equal(captureNote(null as unknown as []), null);
  const now = Date.UTC(2026, 0, 2, 23, 59); // UTC, not local
  assert.equal(
    captureNote([{ tool: "write", path: "src/a.ts", ok: true }], now),
    "2026-01-02 · build · 1 file(s): src/a.ts",
  );
  assert.equal(
    captureNote([{ tool: "edit", path: "", ok: true }], now),
    "2026-01-02 · build · 1 file(s)",
    "a mutation without a path still counts",
  );
});

test("captureNote: three distinct paths at most, count is the mutation count", () => {
  const now = Date.UTC(2026, 5, 7);
  const mutations = [
    { tool: "write", path: "src/a.ts", ok: true },
    { tool: "edit", path: "src/a.ts", ok: true },
    { tool: "write", path: "src/b.ts", ok: true },
    { tool: "write", path: "src/c.ts", ok: true },
    { tool: "write", path: "src/d.ts", ok: true },
  ];
  assert.equal(
    captureNote(mutations, now),
    "2026-06-07 · build · 5 file(s): src/a.ts, src/b.ts, src/c.ts",
  );
});

// ===========================================================================
// restore — shaky concepts (concepts.json, derive fallback, fail-open)
// ===========================================================================

test("restore: shaky concepts come from concepts.json, max 5, worst first", (t) => {
  const home = tempHome(t);
  const globalDir = path.join(home, ".compagnon", "opencode");
  fs.mkdirSync(globalDir, { recursive: true });
  fs.writeFileSync(
    conceptsFilePath(globalDir),
    JSON.stringify({
      beta: { level: "shaky", firstTry: 0.3 },
      alpha: { level: "shaky", firstTry: 0.1 },
      gamma: { level: "shaky", firstTry: null },
      delta: { level: "shaky", firstTry: 0.4 },
      epsilon: { level: "shaky", firstTry: 0.5 },
      zeta: { level: "shaky", firstTry: 0.6 },
      solid_one: { level: "solid", firstTry: 0.95 },
      exposed_one: { level: "exposed", firstTry: null },
    }),
  );
  const shaky = readShakyConcepts();
  assert.deepEqual(shaky, ["alpha", "beta", "delta", "epsilon", "zeta"], "5 worst, null last");
  assert.equal(shaky.length, SHAKY_CONCEPTS_LIMIT);
  assert.equal(shakyConceptsLine(shaky), "Shaky concepts to re-anchor (max 5): alpha, beta, delta, epsilon, zeta");

  const message = buildRestoreMessage("/proj/.compagnon", SKILL_DIR);
  assert.ok(message.endsWith("Shaky concepts to re-anchor (max 5): alpha, beta, delta, epsilon, zeta"));
  assert.ok(message.includes("State directory: /proj/.compagnon"), "phase-1 pointers stay intact");
  assert.ok(!message.includes("solid_one"));
  assert.ok(!message.includes("exposed_one"));
});

test("restore: an absent concepts.json is derived from the deck", (t) => {
  const home = tempHome(t);
  const globalDir = path.join(home, ".compagnon", "opencode");
  const lesson = createLesson(globalDir, { title: "Rate limits" }, "/tmp/project");
  const { quizzes } = addItems(globalDir, {
    lesson_id: lesson.id,
    quiz: [
      {
        question: "Where does the counter live?",
        options: ["Client", "Server"],
        answer_index: 0,
        tags: ["rate-limiting"],
      },
    ],
  });
  answerQuiz(globalDir, { quiz_id: quizzes[0].id, chosen_index: 1 }); // a miss is shaky
  assert.equal(fs.existsSync(conceptsFilePath(globalDir)), false);

  const message = buildRestoreMessage("/proj/.compagnon", SKILL_DIR);
  assert.ok(
    message.endsWith("Shaky concepts to re-anchor (max 5): rate-limiting"),
    `derived shaky line expected, got: ${message.slice(-120)}`,
  );
});

test("restore: no shaky concept, no line — and a corrupt file is fail-open", (t) => {
  const home = tempHome(t);
  const globalDir = path.join(home, ".compagnon", "opencode");
  fs.mkdirSync(globalDir, { recursive: true });
  fs.writeFileSync(
    conceptsFilePath(globalDir),
    JSON.stringify({ solid_one: { level: "solid", firstTry: 0.9 }, exposed_one: { level: "exposed", firstTry: null } }),
  );
  const message = buildRestoreMessage("/proj/.compagnon", SKILL_DIR);
  assert.ok(!message.includes("Shaky concepts"));
  assert.ok(message.includes("Restarting or compacting is not approval."));

  fs.writeFileSync(conceptsFilePath(globalDir), "{ not json", "utf8");
  assert.deepEqual(readShakyConcepts(), []);
  assert.ok(!buildRestoreMessage("/proj/.compagnon", SKILL_DIR).includes("Shaky concepts"));

  fs.writeFileSync(conceptsFilePath(globalDir), "[]", "utf8");
  assert.deepEqual(readShakyConcepts(), []);
  assert.ok(!buildRestoreMessage("/proj/.compagnon", SKILL_DIR).includes("Shaky concepts"));
});

test("restore: the shaky list is injectable, so the builder stays deterministic", (t) => {
  const home = tempHome(t);
  const globalDir = path.join(home, ".compagnon", "opencode");
  fs.mkdirSync(globalDir, { recursive: true });
  fs.writeFileSync(conceptsFilePath(globalDir), JSON.stringify({ disk_one: { level: "shaky", firstTry: 0.2 } }));

  const injected = buildRestoreMessage("/proj/.compagnon", SKILL_DIR, ["given_one", "given_one", " "]);
  assert.ok(injected.endsWith("Shaky concepts to re-anchor (max 5): given_one"));
  assert.ok(!injected.includes("disk_one"), "an injected list wins over the disk");

  const flattened = buildRestoreMessage("/proj/.compagnon", SKILL_DIR, ["weird\nname"]);
  assert.ok(
    flattened.endsWith("Shaky concepts to re-anchor (max 5): weird name"),
    "a concept name can never open a new line in the injected message",
  );

  const quiet = buildRestoreMessage("/proj/.compagnon", SKILL_DIR, []);
  assert.ok(!quiet.includes("Shaky concepts"), "an empty injected list omits the line");
  assert.ok(!quiet.endsWith("\n"), "no dangling blank line either");
  assert.ok(quiet.includes("Restarting or compacting is not approval."), "the pointers are untouched");
});

test("restore: no global directory at all is an empty shaky list, not an error", (t) => {
  tempHome(t); // no ~/.compagnon created
  assert.deepEqual(readShakyConcepts(), []);
  const message = buildRestoreMessage("/proj/.compagnon", SKILL_DIR);
  assert.ok(!message.includes("Shaky concepts"));
  assert.ok(message.includes("/pkg/skills/compagnon/SKILL.md"));
});

// ---------------------------------------------------------------------------
// Audit externe F3 : le titre « ## Build log » doit être une ligne exacte.
// Un « ## Build logs » / « ## Build log archive » de l'apprenant n'est ni
// renommé ni vidé.
// ---------------------------------------------------------------------------

test("audit F3: « ## Build logs » (pluriel) — prose intacte, section ajoutée séparée", () => {
	const text = "# Progress\n\n## Build logs\n\nMy own notes about the build.\nMore prose I care about.\n";
	const out = mergeBuildLog(text, "2026-01-01 did X", 30);
	assert.ok(out.includes("## Build logs"), "le titre pluriel n'est pas renommé");
	assert.ok(out.includes("My own notes about the build."), "la prose survit");
	assert.ok(out.includes("More prose I care about."), "toute la prose survit");
	assert.ok(out.includes("## Build log\n\n- 2026-01-01 did X"), "une section distincte est ajoutée");
});

test("audit F3: vraie section « ## Build log » — fusion mécanique, max 30", () => {
	let text = "# Progress\n\n## Build log\n\n- 2025-12-31 first\n";
	for (let i = 0; i < 35; i += 1) text = mergeBuildLog(text, `2026-01-01 line ${i}`, 30);
	const bullets = text.split("\n").filter((l) => l.startsWith("- "));
	assert.equal(bullets.length, 30, "cap mécanique tenu");
	assert.ok(bullets[0].includes("line 5"), "les plus anciennes tombent");
	assert.ok(bullets[29].includes("line 34"), "la plus récente reste");
	assert.ok(!text.includes("2025-12-31 first"), "l'ancienne entrée est sortie du cap");
});

test("audit F3: archive nommée « ## Build log archive » intacte", () => {
	const text = "# P\n\n## Build log archive\n\nOld mechanical lines.\n\n## Build log\n\n- a\n";
	const out = mergeBuildLog(text, "new line", 30);
	assert.ok(out.includes("## Build log archive"), "archive conservée");
	assert.ok(out.includes("Old mechanical lines."), "contenu de l'archive conservé");
});

test("audit F3: les sections après « ## Build log » restent intactes", (t) => {
	const dir = tempDeck(t);
	const progress = path.join(dir, "progress.md");
	const text =
		"# Progress\n\n## Build log\n\n- 2026-01-01 first\n\n## Pending decision\n\nUse SQLite, awaiting Implement.\n\n## Notes\n\nLearner prose.\n";
	fs.writeFileSync(progress, text, "utf8");

	let merged = text;
	for (let i = 0; i < 5; i += 1) merged = mergeBuildLog(merged, `2026-01-02 line ${i}`, 30);
	fs.writeFileSync(progress, merged, "utf8");

	assert.ok(merged.includes("## Pending decision"), "le titre suivant survit");
	assert.ok(merged.includes("Use SQLite, awaiting Implement."), "la prose suivante survit");
	assert.ok(merged.includes("## Notes"), "les sections suivantes survivent");
	assert.ok(merged.includes("Learner prose."), "la prose de fin survit");
	assert.equal(hasPendingDecision(progress), true, "hasPendingDecision reste vrai");
	const bullets = merged.split("\n").filter((line) => line.startsWith("- "));
	assert.equal(bullets.length, 6, "les puces de la seule section Build log tournent");
	assert.ok(bullets[0]?.includes("first"), "l'entrée capée la plus ancienne reste dans la section");
});
