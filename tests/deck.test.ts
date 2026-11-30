/**
 * Deck + SM-2 + concepts — port of learn-with-claude `test/learn.test.js`
 * (MIT, Copyright (c) 2026 Khalid Baba) to the pure module `extensions/deck.ts`,
 * plus the tests doc/06 adds on top of lwc: the `concepts.json` derivation,
 * a corrupt-deck quarantine, atomic saves, and the cross-project deck.
 *
 * What is ported 1:1 (same assertions, lwc order):
 *  - lesson → quiz → missed answer becomes a flashcard due in 10 min, once;
 *  - SM-2 intervals grow and `again` resets;
 *  - due cards + progress stats (lessons, first-try accuracy, streak, weakest
 *    topics);
 *  - a live lesson never leaks the answer before the learner answered;
 *  - dashboard answers are reported back to the agent exactly once
 *    (`takeUnreported`), in-chat answers are not;
 *  - one live lesson per project, and a finished lesson stays 2 hours.
 *
 * What is adapted:
 *  - the frozen generation of lwc's `mode.json` (excluded from the port:
 *    `mode` belongs to config.ts) is not replaced by a fake mode; the test
 *    asserts `progress()` does NOT invent a `mode` key instead;
 *  - lwc's first three tests share one store (they build on each other); here
 *    they share one temp deck, and every other test gets a fresh directory so
 *    an assertion can never depend on test order;
 *  - the dashboard/MCP/hooks tests of lwc target the server and the CLI, which
 *    are separate bricks (server.ts, index.ts): their deck-level invariants
 *    (no answer leak, report-once) are covered here on the pure module.
 *
 * Added by this task (doc/06, doc/10 §Phase 3):
 *  - `deriveConcepts` levels with the exact doc/06 thresholds, `since`,
 *    `firstTry` (including `null`), the learning-zone rule and the `missed` tag;
 *  - `writeConcepts` flushes `concepts.json` atomically, never rewrites the deck;
 *  - corrupt deck → empty deck + `deck.json.bak` (the next corruption does not
 *    erase the first snapshot); a parsable-but-partial deck is repaired;
 *  - atomic save: no `.tmp` left behind, a failed rename keeps the old deck;
 *  - two projects in ONE global deck file (cross-project by construction).
 *
 * Every test works in `fs.mkdtempSync(...)`: the real `~/.compagnon/` is
 * never read nor written.
 *
 * Run: `node --test tests/deck.test.ts`
 */

import { after, test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

import {
  DECK_VERSION,
  MISSED_TAG,
  addItems,
  answerQuiz,
  completeLesson,
  conceptsFilePath,
  createLesson,
  deckFilePath,
  deriveConcepts,
  dueCards,
  gradeCard,
  liveLessons,
  loadDeck,
  progress,
  saveDeck,
  schedule,
  takeUnreported,
  writeConcepts,
} from "../src/deck.ts";
import type {
  Card,
  DeckData,
  FlashcardInput,
  Grade,
  Quiz,
  QuizAttempt,
  QuizKind,
} from "../src/deck.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The deck shared by the three ported lwc tests (lwc shares one store too). */
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-deck-test-"));
/** The fake project directory of the shared lesson, as lwc used `process.cwd()`. */
const SHARED_PROJECT = "/tmp/compagnon-deck-projects/calendar-api";

after(() => fs.rmSync(HOME, { recursive: true, force: true }));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Fresh temp deck directory, removed after the test. */
function tempDeck(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-deck-case-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function emptyDeck(): DeckData {
  return { version: DECK_VERSION, lessons: [], cards: [], quizzes: [], activity: [] };
}

/** A hand-built card (concepts are a pure derivation: no I/O needed). */
function unitCard(id: string, over: Partial<Card> = {}): Card {
  return {
    id,
    lessonId: "lesson_unit",
    front: `front ${id}`,
    back: `back ${id}`,
    tags: [],
    ease: 2.5,
    interval: 0,
    reviews: 0,
    lapses: 0,
    createdAt: 0,
    due: 0,
    lastReviewed: null,
    firstTry: null,
    ...over,
  };
}

function unitQuiz(id: string, over: Partial<Quiz> = {}): Quiz {
  return {
    id,
    lessonId: "lesson_unit",
    kind: "check",
    question: `question ${id}`,
    options: ["a", "b"],
    answerIndex: 0,
    explanation: "",
    tags: [],
    createdAt: 0,
    attempts: [],
    ...over,
  };
}

function unitAttempt(correct: boolean, chosen = correct ? 0 : 1): QuizAttempt {
  return { at: 1, chosen, correct, source: "agent", reported: true };
}

/** One quiz per entry of `correct`, each answered once, tagged `tag`. */
function firstAttempts(tag: string, correct: boolean[]): Quiz[] {
  return correct.map((ok, i) => unitQuiz(`quiz_${tag}_${i}`, { tags: [tag], createdAt: 1, attempts: [unitAttempt(ok)] }));
}

// ===========================================================================
// Ported from learn-with-claude test/learn.test.js
// ===========================================================================

test("lesson → quiz → miss becomes flashcard → complete", () => {
  const lesson = createLesson(HOME, { title: "Rate limit login", critique: "Use a sliding window" }, SHARED_PROJECT);
  assert.match(lesson.id, /^lesson_[0-9a-f]{8}$/);
  assert.equal(lesson.project, "calendar-api");
  assert.equal(lesson.status, "live");
  assert.equal(lesson.completedAt, null);
  assert.equal(lesson.updatedAt, lesson.createdAt);
  assert.deepEqual([lesson.notes, lesson.changes, lesson.concepts], [[], [], []]);

  const { cards, quizzes } = addItems(HOME, {
    lesson_id: lesson.id,
    flashcards: [{ front: "Why rate-limit login?", back: "Stops credential stuffing", tags: ["security"] }],
    quiz: [
      {
        question: "Where should the check go?",
        options: ["Client", "Server, before DB"],
        answer_index: 1,
        explanation: "Client can be bypassed",
        tags: ["security"],
      },
      { question: "Q2", options: ["a", "b", "c"], answer_index: 0, explanation: "x" },
    ],
  });
  assert.equal(cards.length, 1);
  assert.equal(quizzes.length, 2);
  assert.equal(cards[0].ease, 2.5);
  assert.equal(cards[0].interval, 0);
  assert.equal(cards[0].reviews, 0);
  assert.equal(cards[0].firstTry, null, "an ordinary card has no quiz answer");
  assert.equal(cards[0].due - cards[0].createdAt, DAY, "a new card is due tomorrow");

  const wrong = answerQuiz(HOME, { quiz_id: quizzes[0].id, chosen_index: 0 });
  assert.equal(wrong.correct, false);
  assert.equal(wrong.chosen, "Client");
  assert.equal(wrong.correct_index, 1);
  assert.equal(wrong.correct_answer, "Server, before DB");
  assert.equal(wrong.explanation, "Client can be bypassed");
  assert.ok(wrong.created_flashcard, "a missed question becomes a flashcard");

  const miss = loadDeck(HOME).cards.find((c) => c.id === wrong.created_flashcard);
  assert.ok(miss);
  assert.equal(miss.due - miss.createdAt, 10 * MIN, "due in 10 minutes, not tomorrow");
  assert.deepEqual(miss.tags, ["security", MISSED_TAG]);
  assert.equal(miss.fromQuiz, quizzes[0].id);
  assert.equal(miss.firstTry, false, "the first answer to the linked quiz was wrong");
  assert.match(miss.back, /^Server, before DB\n\nClient can be bypassed$/);

  // Retrying the same quiz must not duplicate the miss card.
  assert.equal(answerQuiz(HOME, { quiz_id: quizzes[0].id, chosen_index: 0 }).created_flashcard, null);

  assert.equal(answerQuiz(HOME, { quiz_id: quizzes[1].id, chosen_index: 0 }).correct, true);
  const { score, lesson: done } = completeLesson(HOME, {
    lesson_id: lesson.id,
    summary: "done",
    changes: [{ file: "a.js", what: "x", why: "y" }],
  });
  assert.deepEqual(score, { answered: 2, correctFirstTry: 1, total: 2 });
  assert.equal(done.status, "done");
  assert.equal(done.summary, "done");
  assert.deepEqual(done.changes, [{ file: "a.js", what: "x", why: "y" }]);

  assert.throws(() => answerQuiz(HOME, { quiz_id: quizzes[0].id, chosen_index: 9 }), /chosen_index/);
  assert.throws(() => addItems(HOME, { lesson_id: "nope" }), /Unknown lesson_id/);
});

test('spaced repetition intervals grow, and "again" resets', () => {
  const now = 0;
  const card = unitCard("card_unit");
  schedule(card, "good", now);
  assert.equal(card.interval, 1);
  schedule(card, "good", now);
  assert.equal(card.interval, 2.5);
  schedule(card, "easy", now);
  assert.ok(card.interval > 7);
  // exact lwc arithmetic: prev 2.5 × (OLD ease 2.5 × 1.3) = 8.125 → 8.1, ease +0.15 after
  assert.equal(card.interval, 8.1);
  assert.ok(Math.abs(card.ease - 2.65) < 1e-9);
  schedule(card, "again", now);
  assert.equal(card.interval, 0);
  assert.equal(card.lapses, 1);
  assert.ok(Math.abs(card.ease - 2.45) < 1e-9);
  assert.ok(card.due < DAY);
  assert.equal(card.due, 10 * MIN);
  assert.equal(card.reviews, 4);
  assert.equal(card.lastReviewed, now);
  assert.throws(() => schedule(card, "meh" as Grade), /grade/);
  // "hard" multiplies by 1.2 and lowers the ease, never below 1.3
  const hard = unitCard("card_hard", { interval: 10 });
  schedule(hard, "hard", now);
  assert.equal(hard.interval, 12);
  assert.ok(Math.abs(hard.ease - 2.35) < 1e-9);
  const floored = unitCard("card_floor", { ease: 1.35 });
  schedule(floored, "again", now);
  assert.equal(floored.ease, 1.3);
});

test("due cards and progress", () => {
  const due = dueCards(HOME, {});
  assert.equal(due.some((c) => c.tags.includes(MISSED_TAG)), false, "miss card is due in 10 min, not now");
  const upcoming = dueCards(HOME, { include_upcoming: true });
  assert.ok(upcoming.length >= 2);
  assert.equal(upcoming.every((c) => c.lesson === "Rate limit login"), true, "each card carries its lesson title");

  const p = progress(HOME);
  assert.equal(p.lessons, 1);
  assert.equal(p.cards, 2);
  assert.equal(p.cards_due, 0);
  assert.equal(p.quizzes_answered, 2);
  assert.equal(p.first_try_accuracy, 50);
  assert.equal(p.streak_days, 1);
  assert.deepEqual(p.weakest_topics, ["security"]);
  assert.deepEqual(
    p.recent_lessons.map((l) => [l.title, l.project]),
    [["Rate limit login", "calendar-api"]],
  );
  assert.equal("mode" in p, false, "mode belongs to config.ts, the deck never invents one");
  assert.equal(p.insights.days.length, 14);
  assert.equal(p.insights.projects, 1);
});

test("live lesson hides answers until answered, dashboard answers flow back once", (t) => {
  const dir = tempDeck(t);
  const lesson = createLesson(dir, { title: "Sidecar lesson" }, "/tmp/compagnon-deck-projects/sidecar");
  const { quizzes } = addItems(dir, {
    lesson_id: lesson.id,
    notes: [{ title: "Trust boundaries", body: "Validate on the server.\n```js\nparse(x)\n```" }],
    quiz: [
      { kind: "predict", question: "Where to validate?", options: ["client", "server"], answer_index: 1, explanation: "client is bypassable" },
      { kind: "diff", question: "Why before the DB call?", options: ["speed", "safety", "style"], answer_index: 1, explanation: "never trust input" },
    ],
  });
  assert.throws(
    () => addItems(dir, { lesson_id: lesson.id, quiz: [{ kind: "bogus" as QuizKind, question: "q", options: ["a", "b"], answer_index: 0 }] }),
    /kind/,
  );

  let live = liveLessons(dir)[0];
  assert.equal(live.id, lesson.id);
  assert.equal(live.status, "live");
  assert.equal(live.notes.length, 1);
  assert.equal(live.quizzes[0].kind, "predict");
  assert.equal(live.quizzes[1].kind, "diff");
  assert.equal(live.quizzes[0].answered, null);
  assert.equal(live.quizzes[0].options.length, 2, "the options are shown, the answer is not");
  assert.equal(live.cards, 0);
  assert.equal(JSON.stringify(live.quizzes).includes("answerIndex"), false, "answer never leaks before answering");

  answerQuiz(dir, { quiz_id: quizzes[0].id, chosen_index: 0, source: "dashboard" });
  live = liveLessons(dir)[0];
  assert.deepEqual(live.quizzes[0].answered, {
    chosen: 0,
    correct: false,
    correctIndex: 1,
    explanation: "client is bypassable",
  });

  // The report queue hands a dashboard answer back exactly once.
  assert.deepEqual(takeUnreported(dir), [{ question: "Where to validate?", correct: false, chose: "client", answer: "server" }]);
  assert.deepEqual(takeUnreported(dir), [], "never the same item twice");

  // In-chat answers are not re-reported.
  answerQuiz(dir, { quiz_id: quizzes[1].id, chosen_index: 1 });
  assert.deepEqual(takeUnreported(dir), []);
  assert.equal(loadDeck(dir).quizzes[1].attempts[0].reported, true);

  const done = completeLesson(dir, { lesson_id: lesson.id, changes: [{ file: "a.js:3", what: "x", why: "y" }] });
  assert.equal(done.lesson.status, "done");
  assert.deepEqual(done.missed, [{ question: "Where to validate?", chose: "client", correct: "server" }]);
  assert.equal(done.cards, 1, "only the missed question created a card");
  assert.equal(liveLessons(dir)[0].status, "done", "stays visible after completion");
  assert.equal(liveLessons(dir, Date.now() + 3 * HOUR).length, 0, "gone after 2h");
});

test("progress insights: topics weakest first, fixed mistakes, memory buckets", (t) => {
  const dir = tempDeck(t);
  const lesson = createLesson(dir, { title: "Insights" }, "/tmp/compagnon-deck-projects/insights");
  const { quizzes } = addItems(dir, {
    lesson_id: lesson.id,
    quiz: [
      { question: "weak q", options: ["a", "b"], answer_index: 0, explanation: "e1", tags: ["weak-topic"] },
      { question: "strong q", options: ["a", "b"], answer_index: 0, explanation: "e2", tags: ["strong-topic"] },
    ],
  });
  answerQuiz(dir, { quiz_id: quizzes[0].id, chosen_index: 1 }); // missed
  answerQuiz(dir, { quiz_id: quizzes[1].id, chosen_index: 0 }); // passed

  let insights = progress(dir).insights;
  const weak = insights.topics.find((x) => x.tag === "weak-topic");
  assert.ok(weak);
  assert.equal(weak.accuracy, 0);
  assert.equal(weak.now, 0);
  assert.ok(insights.topics.indexOf(weak) < insights.topics.findIndex((x) => x.tag === "strong-topic"), "weakest first");
  assert.equal(insights.days.length, 14);
  assert.ok(insights.days[13].missed >= 1 && insights.days[13].correct >= 1, "today counts both");
  assert.deepEqual(insights.memory, { new: 1, learning: 0, young: 0, mature: 0 });
  assert.equal(insights.fixed, 0);
  assert.equal(insights.concepts, 2, "the two quiz tags");
  assert.equal(insights.projects, 1);

  answerQuiz(dir, { quiz_id: quizzes[0].id, chosen_index: 0 }); // retry, now right
  insights = progress(dir).insights;
  assert.equal(insights.fixed, 1);
  assert.equal(insights.topics.find((x) => x.tag === "weak-topic")?.now, 1, "after retries");
  assert.equal(insights.topics.find((x) => x.tag === "weak-topic")?.accuracy, 0, "first try stays honest");
});

test("one live lesson per project, newest first", (t) => {
  const dir = tempDeck(t);
  createLesson(dir, { title: "API lesson" }, "/tmp/compagnon-deck-projects/api");
  createLesson(dir, { title: "Web lesson" }, "/tmp/compagnon-deck-projects/web");
  createLesson(dir, { title: "API lesson v2" }, "/tmp/compagnon-deck-projects/api/");

  const lives = liveLessons(dir);
  assert.deepEqual(lives.map((l) => l.project).sort(), ["api", "web"]);
  assert.equal(new Set(lives.map((l) => l.project)).size, lives.length, "one lesson per project");
  assert.equal(lives.find((l) => l.project === "api")?.title, "API lesson v2", "the newest lesson of a project");
});

// ===========================================================================
// Added: cross-project deck, grading, due cards, validation
// ===========================================================================

test("cross-project: two projects share ONE global deck file", (t) => {
  const dir = tempDeck(t);
  const api = createLesson(dir, { title: "API" }, "/x/api");
  const web = createLesson(dir, { title: "Web" }, "/x/web");
  addItems(dir, { lesson_id: api.id, flashcards: [{ front: "f1", back: "b1", tags: ["api-topic"] }] });
  addItems(dir, { lesson_id: web.id, flashcards: [{ front: "f2", back: "b2", tags: ["web-topic"] }] });

  assert.deepEqual(fs.readdirSync(dir).sort(), ["deck.json"], "one deck file, no per-project deck");
  const deck = loadDeck(dir);
  assert.deepEqual(deck.lessons.map((l) => [l.project, l.title]), [["api", "API"], ["web", "Web"]]);
  assert.equal(deck.cards.length, 2);
  assert.equal(progress(dir).insights.projects, 2);
  assert.deepEqual(Object.keys(deriveConcepts(deck)), ["api-topic", "web-topic"]);
  assert.deepEqual(
    dueCards(dir, { include_upcoming: true }).map((c) => c.lesson).sort(),
    ["API", "Web"],
    "each card resolves its own project's lesson",
  );
  // A second project's lesson never hides the first one from the Live tab.
  assert.deepEqual(liveLessons(dir).map((l) => l.project).sort(), ["api", "web"]);
});

test("gradeCard: SM-2 grades persisted, review logged, unknown id throws", (t) => {
  const dir = tempDeck(t);
  const lesson = createLesson(dir, { title: "Grade" }, "/x/grade");
  const { cards } = addItems(dir, { lesson_id: lesson.id, flashcards: [{ front: "f", back: "b" }] });

  const good = gradeCard(dir, { card_id: cards[0].id, grade: "good" });
  assert.equal(good.interval_days, 1);
  assert.ok(Math.abs(new Date(good.next_due).getTime() - (Date.now() + DAY)) < 5 * MIN);
  let stored = loadDeck(dir).cards[0];
  assert.equal(stored.reviews, 1);
  assert.equal(stored.interval, 1);
  assert.ok(stored.lastReviewed !== null && stored.lastReviewed > 0);
  assert.deepEqual(progress(dir).insights.memory, { new: 0, learning: 1, young: 0, mature: 0 });

  const again = gradeCard(dir, { card_id: cards[0].id, grade: "again" });
  assert.equal(again.interval_days, 0);
  const lapseDelay = new Date(again.next_due).getTime() - Date.now();
  assert.ok(lapseDelay > 0 && lapseDelay <= 10 * MIN + 5000, "a lapse comes back in 10 minutes");
  stored = loadDeck(dir).cards[0];
  assert.equal(stored.lapses, 1);
  assert.equal(loadDeck(dir).activity.filter((a) => a.kind === "review").length, 2);
  assert.throws(() => gradeCard(dir, { card_id: "card_nope", grade: "good" }), /Unknown card_id/);
  assert.throws(() => gradeCard(dir, { card_id: cards[0].id, grade: "meh" as Grade }), /grade/);
});

test("dueCards: a missed card returns in 10 minutes; tag, limit and clock are honoured", (t) => {
  const dir = tempDeck(t);
  const lesson = createLesson(dir, { title: "Due" }, "/x/due");
  const { cards, quizzes } = addItems(dir, {
    lesson_id: lesson.id,
    flashcards: [
      { front: "sql f", back: "b", tags: ["sql"] },
      { front: "js f", back: "b", tags: ["js"] },
    ],
    quiz: [{ question: "q", options: ["a", "b"], answer_index: 0, tags: ["sql"] }],
  });
  answerQuiz(dir, { quiz_id: quizzes[0].id, chosen_index: 1 });
  const miss = loadDeck(dir).cards.find((c) => c.fromQuiz === quizzes[0].id);
  assert.ok(miss);

  assert.equal(dueCards(dir, { now: miss.createdAt + 10 * MIN - 1 }).length, 0, "not before the 10 minutes are over");
  const lapse = dueCards(dir, { now: miss.createdAt + 10 * MIN });
  assert.deepEqual(lapse.map((c) => c.id), [miss.id]);
  assert.equal(lapse[0].lesson, "Due");

  const all = dueCards(dir, { now: cards[0].due + 1 });
  assert.equal(all.length, 3);
  assert.equal(all[0].id, miss.id, "soonest first");
  assert.equal(dueCards(dir, { now: cards[0].due + 1, tag: "sql" }).length, 2);
  assert.equal(dueCards(dir, { now: cards[0].due + 1, limit: 1 }).length, 1);
});

test("input validation throws and leaves the deck untouched", (t) => {
  const dir = tempDeck(t);
  const lesson = createLesson(dir, { title: "Validate" }, "/x/validate");
  const { quizzes } = addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "q", options: ["a", "b"], answer_index: 0 }] });
  const before = fs.readFileSync(deckFilePath(dir), "utf8");

  assert.throws(() => createLesson(dir, { title: "" }, "/x"), /title/);
  assert.throws(
    () => addItems(dir, { lesson_id: lesson.id, flashcards: [{ front: "f" } as FlashcardInput] }),
    /front/,
  );
  assert.throws(
    () => addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "q", options: ["a"], answer_index: 0 }] }),
    /options/,
  );
  assert.throws(
    () => addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "q", options: ["a", "b"], answer_index: 2 }] }),
    /answer_index/,
  );
  assert.throws(
    () => addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "q", options: ["a", "b"], answer_index: 0.5 }] }),
    /answer_index/,
  );
  assert.throws(() => addItems(dir, { lesson_id: lesson.id, notes: [{ title: "t", body: "" }] }), /note/);
  assert.throws(() => addItems(dir, { lesson_id: "lesson_nope" }), /Unknown lesson_id/);
  assert.throws(() => answerQuiz(dir, { quiz_id: "quiz_nope", chosen_index: 0 }), /Unknown quiz_id/);
  assert.throws(() => answerQuiz(dir, { quiz_id: quizzes[0].id, chosen_index: 1.5 }), /chosen_index/);
  assert.throws(() => gradeCard(dir, { card_id: "card_nope", grade: "good" }), /Unknown card_id/);

  assert.equal(fs.readFileSync(deckFilePath(dir), "utf8"), before, "a rejected call writes nothing");
});

// ===========================================================================
// Added: concepts derivation (doc/06 §concepts.json)
// ===========================================================================

test("concepts: exposed, shaky and solid follow the doc/06 thresholds", () => {
  const now = 100 * DAY;
  const cards = [
    // solid: no card in the learning zone, longest interval ≥ 21 days
    ...[30, 25, 21, 40, 90].map((interval, i) =>
      unitCard(`card_sql_${i}`, {
        tags: ["sql-indexes"],
        interval,
        reviews: 3,
        createdAt: now - 12 * DAY,
        firstTry: i === 0 ? true : null,
      }),
    ),
    // shaky: two lapses
    unitCard("card_react_0", { tags: ["react-effects"], interval: 5, reviews: 4, lapses: 2, createdAt: now - 3 * DAY }),
    unitCard("card_react_1", { tags: ["react-effects"], interval: 7, reviews: 2, createdAt: now - 2 * DAY }),
    unitCard("card_react_2", { tags: ["react-effects"], interval: 2, reviews: 1, createdAt: now - 1 * DAY }),
    // exposed: just met it, never answered
    unitCard("card_rate_0", { tags: ["rate-limiting"], createdAt: now }),
  ];
  const quizzes = [unitQuiz("quiz_react_0", { tags: ["react-effects"], createdAt: now - 3 * DAY, attempts: [unitAttempt(false)] })];
  const concepts = deriveConcepts({ ...emptyDeck(), cards, quizzes }, now);

  assert.deepEqual(concepts["sql-indexes"], { level: "solid", since: 12, firstTry: 1, cards: 5, lapses: 0 });
  assert.deepEqual(concepts["react-effects"], { level: "shaky", since: 3, firstTry: 0, cards: 3, lapses: 2 });
  assert.deepEqual(concepts["rate-limiting"], { level: "exposed", since: 0, firstTry: null, cards: 1, lapses: 0 });
  assert.deepEqual(Object.keys(concepts), ["rate-limiting", "react-effects", "sql-indexes"], "stable sorted keys");
});

test("concepts: exact thresholds, learning zone, missed tag and honest first try", () => {
  const now = 100 * DAY;
  const cards = [
    // 0.8 exactly + interval 21 exactly → solid (raise slowly, but earned)
    unitCard("card_eighty", { tags: ["eighty"], interval: 21, reviews: 3, createdAt: now }),
    // 20.9 days is not mature yet
    unitCard("card_young", { tags: ["young"], interval: 20.9, reviews: 3, firstTry: true, createdAt: now }),
    // one card still in the learning zone blocks solid, even with a mature sibling
    unitCard("card_zone_a", { tags: ["zone"], interval: 30, reviews: 4, firstTry: true, createdAt: now }),
    unitCard("card_zone_b", { tags: ["zone"], interval: 2, reviews: 1, createdAt: now }),
    // a miss-card carries firstTry=false and its quiz's real tags (plus "missed")
    unitCard("card_miss", { tags: ["security", MISSED_TAG], firstTry: false, createdAt: now }),
    // neither shaky nor mature → the conservative fallback label
    unitCard("card_retried", { tags: ["retried"], interval: 10, reviews: 2, createdAt: now }),
  ];
  const quizzes = [
    ...firstAttempts("eighty", [true, true, true, true, false]), // 4/5 = 0.8
    ...firstAttempts("six", [true, true, true, false, false]), // 3/5 = 0.6, exactly the shaky boundary
  ];
  const concepts = deriveConcepts({ ...emptyDeck(), cards, quizzes }, now);

  assert.equal(concepts.eighty.level, "solid");
  assert.equal(concepts.eighty.firstTry, 0.8);
  assert.equal(concepts.young.level, "exposed", "20.9 days is not mature");
  assert.equal(concepts.zone.level, "exposed", "a card in the learning zone blocks solid");
  assert.equal(concepts.six.level, "exposed", "0.6 is not BELOW the shaky threshold");
  assert.equal(concepts.six.firstTry, 0.6);
  assert.equal(concepts.security.level, "shaky", "a missed question makes the topic shaky");
  assert.equal(concepts.security.firstTry, 0);
  assert.equal(concepts.retried.level, "exposed", "not shaky, not mature: never over-claimed");
  assert.equal(MISSED_TAG in concepts, false, "the missed tag itself is never a concept");
  // a quiz-only tag never reaches solid: maturity needs a card with a real interval
  assert.equal(concepts.six.cards, 0);
  assert.equal(concepts.rate_limit_forgotten ?? undefined, undefined);
});

test("writeConcepts flushes the derivation atomically and leaves the deck alone", (t) => {
  const dir = tempDeck(t);
  const lesson = createLesson(dir, { title: "Concepts" }, "/x/concepts");
  const { quizzes } = addItems(dir, {
    lesson_id: lesson.id,
    quiz: [{ question: "Where?", options: ["client", "server"], answer_index: 1, tags: ["security"] }],
  });
  answerQuiz(dir, { quiz_id: quizzes[0].id, chosen_index: 0 }); // miss → security is shaky
  const deckBefore = fs.readFileSync(deckFilePath(dir), "utf8");

  writeConcepts(dir);
  const file = conceptsFilePath(dir);
  assert.equal(fs.existsSync(file), true);
  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(written, deriveConcepts(loadDeck(dir)));
  assert.equal(written.security.level, "shaky");
  assert.equal(written.security.cards, 1);
  assert.equal(MISSED_TAG in written, false);
  assert.equal(fs.readFileSync(deckFilePath(dir), "utf8"), deckBefore, "the deck is not rewritten");
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], "no temp file left behind");
  assert.equal(JSON.stringify(written).includes("client"), false, "no option text leaks into the concept file");

  // The flush is regenerable: a second call after a change overwrites in place.
  writeConcepts(dir, Date.now() + 2 * DAY);
  const again = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(again.security.since, 2, "since is measured from the deck's own activity, not the flush time");
  assert.equal(JSON.parse(fs.readFileSync(deckFilePath(dir), "utf8")).lessons.length, 1);
});

// ===========================================================================
// Added: robustness (tolerant load, .bak quarantine, atomic save)
// ===========================================================================

test("a corrupt deck becomes an empty deck and is quarantined as .bak", (t) => {
  const dir = tempDeck(t);
  fs.writeFileSync(deckFilePath(dir), "{ this is not json");
  assert.deepEqual(loadDeck(dir), emptyDeck());
  assert.equal(fs.existsSync(deckFilePath(dir)), false, "the corrupt deck is moved out of the way");
  assert.equal(fs.readFileSync(`${deckFilePath(dir)}.bak`, "utf8"), "{ this is not json");

  // A second corruption never erases the first snapshot.
  fs.writeFileSync(deckFilePath(dir), JSON.stringify(["not", "a", "deck"]));
  assert.deepEqual(loadDeck(dir).lessons, []);
  assert.equal(fs.readFileSync(`${deckFilePath(dir)}.bak`, "utf8"), "{ this is not json");
  assert.equal(fs.readFileSync(`${deckFilePath(dir)}.bak.2`, "utf8"), '["not","a","deck"]');

  // After the quarantine a normal write starts a fresh deck in the same place.
  createLesson(dir, { title: "After the crash" }, "/x/after");
  assert.equal(loadDeck(dir).lessons.length, 1);
  assert.equal(fs.existsSync(`${deckFilePath(dir)}.bak`), true, "the snapshots are kept");
});

test("load is tolerant: absent deck, hand-edited deck repaired field by field", (t) => {
  const dir = tempDeck(t);
  assert.deepEqual(loadDeck(dir), emptyDeck());
  assert.deepEqual(fs.readdirSync(dir), [], "reading a missing deck creates nothing");

  fs.writeFileSync(
    deckFilePath(dir),
    JSON.stringify({
      lessons: [{ id: "lesson_1", title: "kept" }, "junk", { title: "no id" }],
      cards: "not an array",
      activity: [{ at: 1, day: "2026-01-01", kind: "lesson" }, { at: "x" }],
      extra: true,
    }),
  );
  const deck = loadDeck(dir);
  assert.equal(deck.version, DECK_VERSION);
  assert.deepEqual(
    deck.lessons.map((l) => [l.id, l.title, l.status, l.project]),
    [["lesson_1", "kept", "live", ""]],
  );
  assert.deepEqual(deck.cards, []);
  assert.deepEqual(deck.activity, [{ at: 1, day: "2026-01-01", kind: "lesson" }]);
  assert.equal(fs.existsSync(`${deckFilePath(dir)}.bak`), false, "a parsable deck is repaired, not quarantined");
});

test("a deck written by learn-with-claude (no firstTry, no updatedAt) is adopted without loss", (t) => {
  const dir = tempDeck(t);
  const earlier = Date.now() - DAY;
  fs.writeFileSync(
    deckFilePath(dir),
    JSON.stringify({
      version: 1,
      lessons: [
        {
          id: "lesson_old",
          title: "Old lwc lesson",
          goal: "",
          critique: "",
          tags: [],
          project: "legacy",
          status: "done",
          createdAt: earlier,
          completedAt: null,
          summary: "",
          changes: [],
          concepts: [],
          notes: [],
        },
      ],
      cards: [
        {
          id: "card_old",
          lessonId: "lesson_old",
          front: "f",
          back: "b",
          tags: ["legacy"],
          ease: 2.5,
          interval: 0,
          reviews: 0,
          lapses: 0,
          createdAt: earlier,
          due: earlier,
          lastReviewed: null,
        },
      ],
      quizzes: [],
      activity: [],
    }),
  );
  const deck = loadDeck(dir);
  assert.equal(deck.cards[0].firstTry, null, "an lwc card gets the new field as null");
  assert.equal(deck.lessons[0].updatedAt, earlier, "updatedAt falls back to createdAt");
  assert.equal(deck.lessons[0].status, "done");
  assert.equal(fs.existsSync(`${deckFilePath(dir)}.bak`), false, "an older format is not corruption");
  assert.equal(dueCards(dir).length, 1, "an imported card is due");
  assert.equal(gradeCard(dir, { card_id: "card_old", grade: "good" }).interval_days, 1);
  assert.equal(deriveConcepts(loadDeck(dir)).legacy.level, "exposed");
});

test("saveDeck is atomic: no temp file survives, a failed rename keeps the previous deck", (t) => {
  const dir = tempDeck(t);
  createLesson(dir, { title: "Atomic" }, "/x/atomic");
  const file = deckFilePath(dir);
  const before = fs.readFileSync(file, "utf8");

  const deck = loadDeck(dir);
  saveDeck(deck, dir);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), deck);
  // A load of what we just saved is the same deck: normalization never drops
  // a field the writer set (the tolerant reader must not silently eat data).
  assert.deepEqual(loadDeck(dir), deck);

  const patched = fs as unknown as { renameSync: unknown };
  const originalRename = patched.renameSync;
  patched.renameSync = (): never => {
    throw new Error("disk full (simulated)");
  };
  try {
    const changed: DeckData = { ...deck, activity: [...deck.activity, { at: Date.now(), day: "2026-01-01", kind: "test" }] };
    assert.throws(() => saveDeck(changed, dir), /disk full/);
  } finally {
    patched.renameSync = originalRename;
  }
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), [], "the temp file is removed");
  assert.equal(fs.readFileSync(file, "utf8"), before, "the previous deck is untouched");
  assert.equal(loadDeck(dir).lessons[0].title, "Atomic");
});

// ---------------------------------------------------------------------------
// Guard rails
// ---------------------------------------------------------------------------

test("deck.ts stays pure: no home directory, no env, no pi import", () => {
  const source = fs.readFileSync(path.join(PKG_DIR, "src", "deck.ts"), "utf8");
  // Scan code only: the doc comments quote the very things they forbid.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.match(code, /import \{ compagnonDir \} from "\.\/config\.ts";/);
  assert.doesNotMatch(code, /node:os|homedir|process\.env|LEARN_HOME/);
  assert.doesNotMatch(code, /from "pi"|@mariozechner/);
  assert.match(code, /export function deckFilePath\(dir: string = compagnonDir\(\)\): string \{/);
  // Every mutator takes its directory explicitly, so tests never touch the real one.
  assert.match(code, /export function createLesson\(dir: string,/);
  assert.match(code, /export function writeConcepts\(dir: string,/);
});

// ---------------------------------------------------------------------------
// Audit externe F2 : le deck GLOBAL est écrit par plusieurs process (deux
// sessions pi, le dashboard réutilisé). Sans verrou, load-modify-save en
// parallèle = last-writer-wins → réponses et leçons perdues.
// ---------------------------------------------------------------------------

test("audit F2: 100 mutations concurrentes de 2 PROCESS distincts — zéro perte", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-f2-"));
	const lesson = createLesson(dir, { title: "T", goal: "g" }, "/tmp/x");
	const childCode = `
import("${path.resolve("src/deck.ts").replace(/\\\\/g, "/")}").then((m) => {
	const dir = ${JSON.stringify(dir)};
	const lessonId = ${JSON.stringify(lesson.id)};
	for (let i = 0; i < 50; i += 1) {
		m.addItems(dir, { lesson_id: lessonId, quiz: [{ question: "q" + process.pid + "-" + i, options: ["a", "b"], answer_index: 1, explanation: "e" }] });
	}
});`;
	const [r1, r2] = await Promise.all([
		new Promise<number>((res) => execFile(process.execPath, ["-e", childCode], (e) => res(e ? 1 : 0))),
		new Promise<number>((res) => execFile(process.execPath, ["-e", childCode], (e) => res(e ? 1 : 0))),
	]);
	assert.equal(r1 + r2, 0, "les children doivent finir sans erreur");
	const db = loadDeck(dir);
	assert.equal(db.quizzes.length, 100, "chaque mutation de chaque process doit survivre");
	assert.ok(!fs.existsSync(path.join(dir, "deck.json.lock")), "verrou libéré");
	fs.rmSync(dir, { recursive: true, force: true });
});

test("audit F2: verrou abandonné (process crashé) récupéré, jamais de blocage", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-f2-"));
	const lockDir = path.join(dir, "deck.json.lock");
	fs.mkdirSync(lockDir); // crash simulé : personne ne le retirera
	fs.utimesSync(lockDir, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
	const lesson = createLesson(dir, { title: "T", goal: "g" }, "/tmp/x"); // doit passer malgré le verrou mort
	assert.ok(lesson, "le verrou abandonné ne bloque pas l'écriture");
	assert.ok(!fs.existsSync(lockDir), "le verrou abandonné est récupéré");
	fs.rmSync(dir, { recursive: true, force: true });
});

test("audit F2: verrou vivant d'un autre process → fail-open à l'échéance (l'apprentissage ne bloque jamais)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-f2-"));
	const lockDir = path.join(dir, "deck.json.lock");
	fs.mkdirSync(lockDir); // détenteur vivant simulé (mtime frais)
	const t0 = Date.now();
	const lesson = createLesson(dir, { title: "T", goal: "g" }, "/tmp/x");
	const ms = Date.now() - t0;
	assert.ok(lesson, "l'écriture passe même sous verrou étranger (advisory)");
	assert.ok(ms >= 400 && ms < 5_000, `borné (~500 ms, pas un blocage), mesuré ${ms} ms`);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("audit externe (bonus): answerIndex hors bornes → le quiz est droppé, jamais clampé à 0", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-aidx-"));
	const lesson = createLesson(dir, { title: "T", goal: "g" }, "/tmp/x");
	addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "ok?", options: ["a", "b"], answer_index: 1, explanation: "e" }] });
	// deck hostile : answer_index 5 sur 2 options — clampé à 0 il enseignerait
	// que « a » est correct ; droppé, il n'enseigne rien du tout.
	const file = path.join(dir, "deck.json");
	const db = JSON.parse(fs.readFileSync(file, "utf8"));
	db.quizzes[0].answerIndex = 5;
	fs.writeFileSync(file, JSON.stringify(db));
	assert.equal(loadDeck(dir).quizzes.length, 0, "quiz corrompu droppé à la normalisation");
	// et depuis compagnon_items : makeQuiz rejette déjà l'entrée hors bornes (la
	// normalisation du fichier est la seconde ligne de défense).
	assert.throws(() => addItems(dir, { lesson_id: lesson.id, quiz: [{ question: "q", options: ["a", "b"], answer_index: 7, explanation: "e" }] }),
		/answer_index/, "l'entrée agent hors bornes est rejetée dès makeQuiz");
	assert.equal(loadDeck(dir).quizzes.length, 0, "rien n'a été écrit");
	fs.rmSync(dir, { recursive: true, force: true });
});

test("normalisation: answerIndex négatif/non entier droppe le quiz, ease et interval bornés", (t) => {
	const dir = tempDeck(t);
	fs.writeFileSync(
		deckFilePath(dir),
		JSON.stringify({
			version: 1,
			lessons: [],
			cards: [
				{
					id: "card_huge",
					lessonId: "lesson_x",
					front: "f",
					back: "b",
					tags: [],
					ease: 1e300,
					interval: 1e300,
					reviews: 0,
					lapses: 0,
					createdAt: 1,
					due: 1,
					lastReviewed: null,
				},
			],
			quizzes: [
				{ id: "quiz_neg", options: ["a", "b"], answerIndex: -1 },
				{ id: "quiz_float", options: ["a", "b"], answerIndex: 0.5 },
				{ id: "quiz_ok", options: ["a", "b"], answerIndex: 1 },
			],
			activity: [],
		}),
	);
	const deck = loadDeck(dir);
	assert.deepEqual(deck.quizzes.map((quiz) => quiz.id), ["quiz_ok"]);
	assert.equal(deck.quizzes[0].answerIndex, 1);
	assert.equal(deck.cards[0].ease, 100, "ease ne peut pas dépasser 100");
	assert.equal(deck.cards[0].interval, 36500, "interval ne peut pas dépasser 100 ans");
	assert.doesNotThrow(() => new Date(deck.cards[0].due).toISOString());
	for (let i = 0; i < 5; i += 1) {
		assert.doesNotThrow(() => gradeCard(dir, { card_id: "card_huge", grade: "easy" }));
	}
	const graded = loadDeck(dir).cards[0];
	assert.ok(graded.ease <= 100 && graded.interval <= 36500, "la notation garde les mêmes bornes");
	assert.doesNotThrow(() => new Date(graded.due).toISOString());
});

test("completeLesson: une liste changes vide ne remplace pas les changes existants", (t) => {
	const dir = tempDeck(t);
	const lesson = createLesson(dir, { title: "Changes" }, "/x/changes");
	const changes = [{ file: "a.ts", what: "added a", why: "because" }];
	addItems(dir, { lesson_id: lesson.id, changes });

	const kept = completeLesson(dir, { lesson_id: lesson.id });
	assert.deepEqual(kept.lesson.changes, changes, "changes existants conservés");
	const alsoKept = completeLesson(dir, { lesson_id: lesson.id, changes: [] });
	assert.deepEqual(alsoKept.lesson.changes, changes, "une liste vide ne les efface pas");

	const replaced = [{ file: "b.ts", what: "added b", why: "new" }];
	const updated = completeLesson(dir, { lesson_id: lesson.id, changes: replaced });
	assert.deepEqual(updated.lesson.changes, replaced, "une vraie liste remplace");
});

test("concepts: une miss-card ne double-compte pas la réponse du quiz source", () => {
	const now = 100 * DAY;
	const wrong = unitQuiz("quiz_miss_src", { tags: ["dedup"], attempts: [unitAttempt(false)] });
	const right = unitQuiz("quiz_right", { tags: ["dedup"], attempts: [unitAttempt(true)] });
	const miss = unitCard("card_miss_dedup", {
		tags: ["dedup", MISSED_TAG],
		fromQuiz: "quiz_miss_src",
		firstTry: false,
		interval: 30,
		reviews: 4,
		createdAt: now,
	});

	const withSource = deriveConcepts({ ...emptyDeck(), cards: [miss], quizzes: [wrong, right] }, now);
	assert.equal(withSource.dedup.firstTry, 0.5, "quiz seul compté: 1 correct sur 2");

	const orphan = deriveConcepts({ ...emptyDeck(), cards: [miss] }, now);
	assert.equal(orphan.dedup.firstTry, 0, "sans quiz source, la carte porte la réponse");
});

test("quiz attempts: première réponse + 20 dernières, à l'écriture et au chargement", (t) => {
	const dir = tempDeck(t);
	const lesson = createLesson(dir, { title: "Attempts" }, "/x/attempts");
	const { quizzes } = addItems(dir, {
		lesson_id: lesson.id,
		quiz: [{ question: "q", options: ["a", "b"], answer_index: 0 }],
	});
	for (let i = 0; i < 50; i += 1) {
		answerQuiz(dir, { quiz_id: quizzes[0].id, chosen_index: i === 0 ? 0 : 1 });
	}
	let stored = loadDeck(dir).quizzes[0];
	assert.equal(stored.attempts.length, 21, "le deck ne grossit pas indéfiniment");
	assert.equal(stored.attempts[0].chosen, 0, "la première réponse est gardée");
	assert.equal(stored.attempts[20].chosen, 1, "la dernière réponse est gardée");

	const raw = JSON.parse(fs.readFileSync(deckFilePath(dir), "utf8"));
	raw.quizzes[0].attempts = Array.from({ length: 100 }, (_, i) => ({
		at: i,
		chosen: 0,
		correct: true,
		source: "agent",
		reported: true,
	}));
	fs.writeFileSync(deckFilePath(dir), JSON.stringify(raw));
	stored = loadDeck(dir).quizzes[0];
	assert.equal(stored.attempts.length, 21, "la normalisation cape aussi un deck hostile");
	assert.equal(stored.attempts[0].at, 0, "la première reste");
	assert.equal(stored.attempts[20].at, 99, "la plus récente reste");
});
