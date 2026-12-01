/**
 * Global SM-2 deck + derived concept levels — a pure module.
 *
 * Faithful TypeScript port of learn-with-claude `mcp/store.js` (MIT, Copyright
 * (c) 2026 Khalid Baba, see THIRD-PARTY-NOTICES.md), minus the parts pi owns
 * elsewhere, plus the one thing doc/06 adds on top: `concepts.json`.
 *
 * Owns `~/.compagnon/opencode/deck.json` — ONE deck for every project (doc/03
 * §Deux emplacements, doc/06 §Deck SM-2 global): lessons, flashcards, quizzes,
 * activity. Quizzes are always graded here (`answerQuiz`), whether the answer
 * came from the chat (`source: "agent"`) or the local dashboard
 * (`source: "dashboard"`); a dashboard answer nobody has heard about yet is
 * handed back once by `takeUnreported()` (doc/06: "jamais deux fois le même
 * item"). SM-2 itself is `schedule()` — the exact lwc arithmetic, "lower fast,
 * raise slowly": `again` drops the card to 10 minutes with ease −0.2 (floor
 * 1.3), `hard` ×1.2, `good`/`easy` grow the interval and move the ease ±0.15.
 *
 * `deriveConcepts()` labels the learner's state per tag from the deck alone
 * (doc/06 §concepts.json): `exposed` / `shaky` / `solid`, with `since` (days
 * since the tag's first activity) and `firstTry` (honest first-answer rate).
 * `writeConcepts()` flushes that derivation atomically. No wiki, no manual
 * concept file: the data decides, the label follows.
 *
 * Contract: doc/06-DASHBOARD-ET-SM2.md EN ENTIER (§Deck, §concepts),
 * doc/03 §Deux emplacements, doc/09 (deck.ts is pure, tested).
 * Constraints (doc/09): pure — `node:*` built-ins plus the relative
 * `./config.ts` (`compagnonDir()`); no pi/TypeBox import, no side effect at
 * import time, no LLM. Erasable-only TypeScript.
 *
 * Deliberate decisions (proposed as D22 in tasks/decisions.md; doc/06 read by
 * function):
 * - **`dir` is an explicit parameter** (first for mutators, optional and
 *   defaulting to `compagnonDir()` for `deckFilePath`/`loadDeck`/`saveDeck`),
 *   never `process.env.LEARN_HOME`: our settings live in `config.json`
 *   (config.ts, D13). Tests inject `fs.mkdtempSync(...)`, so the real
 *   `~/.compagnon/opencode/` is never touched.
 * - **No `mode`** and no agents: lwc's `getMode`/`setMode` and the dashboard
 *   header (`setAgent`, `getAgents`, `agentStamp`) are excluded — `mode` is
 *   config.ts's, the header does not exist here. `progress()` therefore never
 *   sets its optional `mode` field; the caller merges `loadConfig().mode`.
 *   `progress()` still returns the whole lwc stats block, `insights` included.
 * - **`Card.firstTry: boolean | null`** (our addition, doc/06 §Deck): the
 *   learner's FIRST answer to the quiz the card came from, for miss-cards;
 *   `null` for ordinary cards. It feeds `deriveConcepts().firstTry` together
 *   with the quizzes' first attempts — without it a tag that only has cards
 *   could never reach `solid`.
 * - **`createLesson(dir, input, cwd)`** takes the project directory instead of
 *   reading `process.cwd()` (same rule as the port: `project = basename(cwd)`).
 * - **`schedule(card, grade, now?)` mutates and returns the card** (exact lwc
 *   port; `gradeCard` schedules the loaded card in place).
 * - **`dueCards(dir, { ..., now? })`** accepts an injected clock so tests pick
 *   "before/after the 10-minute lapse" deterministically; same for
 *   `liveLessons`/`progress`/`deriveConcepts`/`writeConcepts` (`now`).
 * - **Tolerant load**: absent deck → empty deck; a deck that does not parse (or
 *   is not a JSON object) → empty deck AND the corrupt file is quarantined as
 *   `deck.json.bak` (`deck.json.bak.2`, … if one already exists) so nothing is
 *   lost. A deck that parses is repaired field by field with defaults
 *   (config.ts's philosophy) instead of being thrown away: a truncated or
 *   hand-edited deck keeps every readable lesson/card/quiz.
 *
 * Error policy (documented because it differs between data paths):
 * - INPUT validation THROWS, exactly like lwc ("Each flashcard needs …",
 *   "chosen_index must be …", "Unknown lesson_id …"): the glue tool handler
 *   catches and reports the message to the model.
 * - `saveDeck()` THROWS when the deck cannot be written. The deck is the
 *   source of truth (doc/09 §Persistance); losing a graded card silently is
 *   worse than a surfaced error, and every caller is a tool/dashboard handler
 *   that already catches. Writes are atomic (fully written temp file + fsync +
 *   rename) and the temp file is removed on failure.
 * - `loadDeck()` NEVER throws. `writeConcepts()` never throws either: concepts
 *   are derived, regenerable data flushed on `turn_end` — a failed flush must
 *   never break a turn.
 *
 * Nothing here runs on a hot path of a coding session: the module is called by
 * the compagnon_* tools and the dashboard handler only.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { compagnonDir } from "./config.ts";

// ===========================================================================
// 1. Deck shape (doc/06 §Deck, the JSON written to ~/.compagnon/deck.json)
// ===========================================================================

/** Deck file name inside the global directory. */
export const DECK_FILE_NAME = "deck.json";
/** Derived concept-levels file name inside the global directory (doc/06). */
export const CONCEPTS_FILE_NAME = "concepts.json";
/** Schema version stamped on a fresh deck (same number as lwc's). */
export const DECK_VERSION = 1;
/** Tag added to the flashcard a missed quiz answer creates; never a concept. */
export const MISSED_TAG = "missed";
/** Quiz kinds (doc/06: predict before the code, check on a concept, diff on a real diff). */
export const QUIZ_KINDS = ["predict", "check", "diff"] as const;
export type QuizKind = (typeof QUIZ_KINDS)[number];
/** SM-2 grades, dashboard keys 1-4, in lwc's order. */
export type Grade = "again" | "hard" | "good" | "easy";
/** Where an answer came from: the chat tool (`compagnon_answer`) or the dashboard. */
export type QuizSource = "agent" | "dashboard";

const GRADES: Record<Grade, number> = { again: 0, hard: 1, good: 2, easy: 3 };
/** Cap du journal d'activité (lwc). Exporté : capture.ts n'a plus de miroir (audit n°3 F6). */
export const ACTIVITY_CAP = 5000;

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** A missed answer comes back in 10 minutes (doc/06 §Grading). */
const LAPSE_DELAY_MS = 10 * MINUTE_MS;
/** A finished lesson stays on the Live tab for 2 hours (lwc, doc/06 §Onglets). */
const LIVE_WINDOW_MS = 2 * 60 * MINUTE_MS;

const DEFAULT_EASE = 2.5;
const MIN_EASE = 1.3;
/** Upper bounds keep a hostile/hand-edited deck from overflowing dates. */
const MAX_EASE = 100;
const MAX_INTERVAL_DAYS = 36500;
/** Attempts kept per quiz: the first answer plus the 20 latest. */
const MAX_ATTEMPTS = 21;
/** Maturity threshold, days (doc/06: "maturité ≥ 21 jours"). */
export const MATURE_INTERVAL_DAYS = 21;
/** Below this interval a card is still consolidating ("zone learning"), days. */
export const LEARNING_INTERVAL_DAYS = 3;
/** `shaky` when the honest first-answer rate is below this (doc/06). */
export const SHAKY_ACCURACY = 0.6;
/** `solid` needs at least this first-answer rate (doc/06). */
export const SOLID_ACCURACY = 0.8;

/** One flashcard (doc/06 §Deck + `firstTry`, our addition). */
export interface Card {
  id: string;
  lessonId: string;
  front: string;
  back: string;
  tags: string[];
  /** SM-2 ease factor, never below 1.3. */
  ease: number;
  /** Current interval in days (0 = relearning). */
  interval: number;
  reviews: number;
  lapses: number;
  createdAt: number;
  /** Epoch ms when the card is due. */
  due: number;
  lastReviewed: number | null;
  /** Set on a card created from a missed quiz: that quiz's id. */
  fromQuiz?: string;
  /** First answer to the linked quiz (miss-cards); `null` for ordinary cards. */
  firstTry: boolean | null;
}

/** One attempt at a quiz. `reported` is false until the agent has been told. */
export interface QuizAttempt {
  at: number;
  chosen: number;
  correct: boolean;
  source: string;
  reported: boolean;
}

/** One quiz item of a lesson. */
export interface Quiz {
  id: string;
  lessonId: string;
  kind: QuizKind;
  question: string;
  options: string[];
  /** Index into `options`; never serialized by a live view before answering. */
  answerIndex: number;
  explanation: string;
  tags: string[];
  createdAt: number;
  attempts: QuizAttempt[];
  /** Additive capture field: the quiz was presented in chat (capture.ts). */
  seen?: boolean;
}

/** One walkthrough entry: what changed, where, and why (doc/06 §Live). */
export interface LessonChange {
  file?: string;
  what: string;
  why: string;
}

/** A concept note attached to a lesson (doc/06 §Live). */
export interface LessonNote {
  id: string;
  title: string;
  body: string;
  createdAt: number;
}

/** One lesson; `project` is the basename of the project directory. */
export interface Lesson {
  id: string;
  title: string;
  goal: string;
  critique: string;
  tags: string[];
  project: string;
  status: "live" | "done";
  createdAt: number;
  completedAt: number | null;
  updatedAt: number;
  summary: string;
  changes: LessonChange[];
  /** Concepts named during the lesson (Design checkpoint coverage rule). */
  concepts: string[];
  notes: LessonNote[];
  /** Additive capture field: when the learner approved this step (capture.ts). */
  stepApprovedAt?: number;
}

/** One learning event, kept for the streak and the 14-day chart. */
export interface ActivityEntry {
  at: number;
  /** UTC day key `YYYY-MM-DD` (as lwc: `toISOString().slice(0, 10)`). */
  day: string;
  kind: string;
}

/** The whole global deck. */
export interface DeckData {
  version: number;
  lessons: Lesson[];
  cards: Card[];
  quizzes: Quiz[];
  activity: ActivityEntry[];
}

/** Score of one lesson's quizzes (doc/06 §Quiz, partial allowed). */
export interface LessonScore {
  answered: number;
  correctFirstTry: number;
  total: number;
}

/** Live-tab quiz: the answer is present only once the learner answered. */
export interface LiveQuiz {
  id: string;
  kind: QuizKind;
  question: string;
  options: string[];
  createdAt: number;
  answered: {
    chosen: number;
    correct: boolean;
    correctIndex: number;
    explanation: string;
  } | null;
}

/** One lesson as the Live tab shows it. */
export interface LiveLesson extends Lesson {
  quizzes: LiveQuiz[];
  cards: number;
  score: LessonScore;
}

/** One day of the 14-day activity chart (oldest first, today last). */
export interface DayInsight {
  day: string;
  correct: number;
  missed: number;
  reviews: number;
}

/** Per-topic stats: honest first-try accuracy and where the learner stands now. */
export interface TopicInsight {
  tag: string;
  answered: number;
  firstTry: number;
  now: number;
  cards: number;
  lapses: number;
  accuracy: number;
}

/** "Force mémoire" buckets (doc/06 §Progress). */
export interface MemoryBuckets {
  new: number;
  learning: number;
  young: number;
  mature: number;
}

/** Progress-tab data (lwc `insights()`). */
export interface Insights {
  days: DayInsight[];
  topics: TopicInsight[];
  memory: MemoryBuckets;
  fixed: number;
  projects: number;
  concepts: number;
  answered14: number;
}

/** Progress summary (lwc `progress()` minus the mode it borrowed from config). */
export interface ProgressSummary {
  lessons: number;
  cards: number;
  cards_due: number;
  cards_mature: number;
  quizzes_answered: number;
  first_try_accuracy: number | null;
  streak_days: number;
  weakest_topics: string[];
  insights: Insights;
  recent_lessons: { id: string; title: string; project: string; score: LessonScore }[];
  /**
   * Declared only because doc/06 inherited the key from lwc: this module never
   * sets it — `mode` belongs to `config.ts` (D13). The caller merges
   * `loadConfig().mode` into the value handed to the dashboard/widget.
   */
  mode?: string;
}

/** Derived concept state (doc/06 §concepts.json). */
export type ConceptLevel = "exposed" | "shaky" | "solid";

export interface ConceptState {
  level: ConceptLevel;
  /** Days since the tag's first activity (card/quiz creation). */
  since: number;
  /** First-answer success rate (0-1, 2 decimals); `null` when nothing answered. */
  firstTry: number | null;
  cards: number;
  lapses: number;
}

// ===========================================================================
// 2. Paths, tolerant load, atomic save
// ===========================================================================

/** Deck path for `dir` (defaults to `~/.compagnon/opencode/deck.json`). */
export function deckFilePath(dir: string = compagnonDir()): string {
  return path.join(dir, DECK_FILE_NAME);
}

/** Derived concepts path for `dir` (defaults to `~/.compagnon/opencode/concepts.json`). */
export function conceptsFilePath(dir: string = compagnonDir()): string {
  return path.join(dir, CONCEPTS_FILE_NAME);
}

function isEmptyObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPresent<T>(value: T | null): value is T {
  return value !== null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function strList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isEmptyObject) : [];
}

function emptyDeck(): DeckData {
  return { version: DECK_VERSION, lessons: [], cards: [], quizzes: [], activity: [] };
}

/**
 * Move a deck that cannot be parsed out of the way: `deck.json.bak`, then
 * `deck.json.bak.2`, `deck.json.bak.3`… so a second corruption never erases
 * the first snapshot. Best effort: a failure keeps the corrupt file in place
 * and only means the next load quarantines it again.
 */
function quarantineDeck(file: string): void {
  try {
    if (!fs.statSync(file).isFile()) return; // never move a directory or a link out of the way
  } catch {
    return;
  }
  try {
    let target = `${file}.bak`;
    for (let n = 2; fs.existsSync(target); n += 1) target = `${file}.bak.${n}`;
    fs.renameSync(file, target);
  } catch {
    // Best effort: load still returns an empty deck.
  }
}

/** One card, repaired with defaults (a card without an id is unusable: dropped). */
function normalizeCard(raw: unknown): Card | null {
  if (!isEmptyObject(raw) || typeof raw.id !== "string" || !isSafeId(raw.id)) return null;
  const createdAt = finite(raw.createdAt) ?? 0;
  const card: Card = {
    id: raw.id,
    lessonId: str(raw.lessonId),
    front: str(raw.front),
    back: str(raw.back),
    tags: strList(raw.tags),
    ease: Math.min(MAX_EASE, Math.max(MIN_EASE, finite(raw.ease) ?? DEFAULT_EASE)),
    interval: Math.min(MAX_INTERVAL_DAYS, Math.max(0, finite(raw.interval) ?? 0)),
    reviews: count(raw.reviews),
    lapses: count(raw.lapses),
    createdAt,
    due: finite(raw.due) ?? createdAt,
    lastReviewed: finite(raw.lastReviewed),
    firstTry: typeof raw.firstTry === "boolean" ? raw.firstTry : null,
  };
  if (typeof raw.fromQuiz === "string" && raw.fromQuiz !== "") card.fromQuiz = raw.fromQuiz;
  return card;
}

function normalizeAttempt(raw: Record<string, unknown>): QuizAttempt {
  return {
    at: finite(raw.at) ?? 0,
    chosen: count(raw.chosen),
    correct: raw.correct === true,
    source: str(raw.source, "agent"),
    // An attempt with no flag predates this format: do not re-report it.
    reported: typeof raw.reported === "boolean" ? raw.reported : true,
  };
}

/** Keep the first answer plus the 20 latest: a retried quiz never grows forever. */
function capAttempts(attempts: QuizAttempt[]): QuizAttempt[] {
  if (attempts.length <= MAX_ATTEMPTS) return attempts;
  return [attempts[0], ...attempts.slice(-(MAX_ATTEMPTS - 1))];
}

/** One quiz, repaired with defaults. An out-of-range answer index drops the
 * quiz entirely: clamping to 0 would silently teach that option 0 is correct
 * (audit externe, même famille que M1 — un deck hostile ne doit pas tromper). */
function normalizeQuiz(raw: unknown): Quiz | null {
  if (!isEmptyObject(raw) || typeof raw.id !== "string" || !isSafeId(raw.id)) return null;
  const options = strList(raw.options);
  if (typeof raw.answerIndex !== "number" || !Number.isInteger(raw.answerIndex) || raw.answerIndex < 0) {
    return null;
  }
  const answerIndex = raw.answerIndex;
  if (answerIndex >= options.length) return null;
  const kind = (QUIZ_KINDS as readonly string[]).includes(str(raw.kind)) ? (raw.kind as QuizKind) : "check";
  return {
    id: raw.id,
    lessonId: str(raw.lessonId),
    kind,
    question: str(raw.question),
    options,
    answerIndex,
    explanation: str(raw.explanation),
    tags: strList(raw.tags),
    createdAt: finite(raw.createdAt) ?? 0,
    attempts: capAttempts(records(raw.attempts).map(normalizeAttempt)),
    ...(raw.seen === true ? { seen: true } : {}),
  };
}

function normalizeChange(raw: Record<string, unknown>): LessonChange {
  const change: LessonChange = { what: str(raw.what), why: str(raw.why) };
  if (typeof raw.file === "string" && raw.file !== "") change.file = raw.file;
  return change;
}

function normalizeNote(raw: Record<string, unknown>): LessonNote {
  return { id: str(raw.id), title: str(raw.title), body: str(raw.body), createdAt: finite(raw.createdAt) ?? 0 };
}

/** One lesson, repaired with defaults (an id is required: dropped otherwise). */
function normalizeLesson(raw: unknown): Lesson | null {
  if (!isEmptyObject(raw) || typeof raw.id !== "string" || !isSafeId(raw.id)) return null;
  const createdAt = finite(raw.createdAt) ?? 0;
  const completedAt = finite(raw.completedAt);
  return {
    id: raw.id,
    title: str(raw.title),
    goal: str(raw.goal),
    critique: str(raw.critique),
    tags: strList(raw.tags),
    project: str(raw.project),
    status: raw.status === "done" ? "done" : "live",
    createdAt,
    completedAt,
    updatedAt: finite(raw.updatedAt) ?? completedAt ?? createdAt,
    summary: str(raw.summary),
    changes: records(raw.changes).map(normalizeChange),
    concepts: strList(raw.concepts),
    notes: records(raw.notes).map(normalizeNote),
    ...(finite(raw.stepApprovedAt) != null ? { stepApprovedAt: finite(raw.stepApprovedAt) as number } : {}),
  };
}

function normalizeActivity(raw: unknown): ActivityEntry | null {
  if (!isEmptyObject(raw)) return null;
  const at = finite(raw.at);
  const day = str(raw.day);
  const kind = str(raw.kind);
  if (at === null || day === "" || kind === "") return null;
  return { at, day, kind };
}

/** Field-by-field repair of a parsed deck (config.ts's tolerant philosophy). */
function normalizeDeck(raw: Record<string, unknown>): DeckData {
  return {
    version: count(raw.version) > 0 ? count(raw.version) : DECK_VERSION,
    lessons: records(raw.lessons).map(normalizeLesson).filter(isPresent),
    cards: records(raw.cards).map(normalizeCard).filter(isPresent),
    quizzes: records(raw.quizzes).map(normalizeQuiz).filter(isPresent),
    activity: records(raw.activity).map(normalizeActivity).filter(isPresent),
  };
}

/**
 * Deck from disk. Tolerant by contract (doc/06): a missing deck is an empty
 * deck; an unreadable or non-object one is quarantined (`.bak`) and treated as
 * empty; a parsable-but-partial deck is repaired with defaults. Never throws.
 */
export function loadDeck(dir: string = compagnonDir()): DeckData {
  const file = deckFilePath(dir);
  let text: string;
  try {
    // Audit release M4: a hostile multi-hundred-MB deck must not stall the
    // event loop in a synchronous parse — cap like a corrupt file.
    if (fs.statSync(file).size > 8 * 1024 * 1024) {
      quarantineDeck(file);
      return emptyDeck();
    }
    text = fs.readFileSync(file, "utf8");
  } catch {
    // Absent (first run) or unreadable (permissions): empty, nothing moved —
    // an unreadable file is not a corrupt one.
    return emptyDeck();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    quarantineDeck(file);
    return emptyDeck();
  }
  if (!isEmptyObject(parsed)) {
    quarantineDeck(file);
    return emptyDeck();
  }
  return normalizeDeck(parsed);
}

/**
 * Write `data` to `file` atomically: a sibling temp file is fully written,
 * fsynced and renamed over the target, and removed if anything fails.
 * Throws on failure (see the header: the caller decides what a write error
 * means).
 */
function writeAtomic(file: string, data: string): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  let tempExists = false;
  try {
    const fd = fs.openSync(tmp, "w", 0o600);
    tempExists = true;
    try {
      fs.writeFileSync(fd, data, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    tempExists = false;
  } finally {
    if (tempExists) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Best effort: the next save uses a fresh temp name.
      }
    }
  }
}

/** Persist the deck atomically (creates the global directory when needed). */
export function saveDeck(db: DeckData, dir: string = compagnonDir()): void {
  writeAtomic(deckFilePath(dir), `${JSON.stringify(db, null, 2)}\n`);
}

/**
 * Verrou inter-processus consultatif (audit externe F2). Le deck est GLOBAL :
 * deux sessions pi dans deux projets — et le dashboard d'un autre process —
 * écrivent le même deck.json. Sans verrou, load-modify-save en parallèle est
 * last-writer-wins : une réponse notée, voire une leçon entière, disparaît.
 *
 * - `mkdir` exclusif : atomique sur POSIX et Windows (`EEXIST` = déjà tenu) ;
 * - attente bornée (`LOCK_TIMEOUT_MS`) : les mutations durent quelques ms ;
 * - verrou abandonné (`LOCK_STALE_MS`, process crashé) → récupéré ;
 * - à l'échéance on procède SANS verrou : l'apprentissage ne bloque jamais
 *   une session (doc/09) — une écriture concurrente vaut mieux qu'un échec.
 */
const LOCK_STALE_MS = 5_000;
const LOCK_TIMEOUT_MS = 500;

function sleepSync(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withDeckLock<T>(dir: string, fn: () => T): T {
	const lockDir = `${deckFilePath(dir)}.lock`;
	fs.mkdirSync(path.dirname(lockDir), { recursive: true });
	const start = Date.now();
	for (;;) {
		try {
			fs.mkdirSync(lockDir); // atomique : seul un process le crée
			try {
				return fn();
			} finally {
				try {
					fs.rmSync(lockDir, { recursive: true, force: true });
				} catch {
					/* déjà parti */
				}
			}
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
		}
		try {
			const st = fs.statSync(lockDir);
			if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
				fs.rmSync(lockDir, { recursive: true, force: true }); // process crashé → récupéré
				continue;
			}
		} catch {
			continue; // vient d'être libéré → retenter
		}
		if (Date.now() - start > LOCK_TIMEOUT_MS) return fn(); // advisory : jamais bloquer
		sleepSync(5);
	}
}

/** Read-modify-write helper: `fn` throws before anything is written, like lwc. */
function mutate<T>(dir: string, fn: (db: DeckData) => T): T {
	return withDeckLock(dir, () => {
		const db = loadDeck(dir);
		const result = fn(db);
		saveDeck(db, dir);
		return result;
	});
}

// ===========================================================================
// 3. Small helpers (ids, activity, grades)
// ===========================================================================

/** `card_1a2b3c4d`: 4 random bytes, same shape as lwc. */
/** Audit release M1: ids reach HTML attributes — restrict them to a plain charset. */
function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(4).toString("hex")}`;
}

/** UTC day key, as lwc: streaks and charts are timezone-stable. */
/** Clé de jour UTC — streaks et graphes stables par fuseau. Exporté (F6). */
export function dayKey(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/** Journalise une entrée d'activité (cap 5000). Exporté (F6). */
export function logActivity(db: DeckData, kind: string, now: number): void {
  db.activity.push({ at: now, day: dayKey(now), kind });
  if (db.activity.length > ACTIVITY_CAP) db.activity = db.activity.slice(-ACTIVITY_CAP);
}

/** Score of one lesson: answered quizzes, first-try successes, all quizzes. */
export function lessonScore(db: DeckData, lessonId: string): LessonScore {
  const quizzes = db.quizzes.filter((q) => q.lessonId === lessonId);
  const answered = quizzes.filter((q) => q.attempts.length > 0);
  return {
    answered: answered.length,
    correctFirstTry: answered.filter((q) => q.attempts[0].correct).length,
    total: quizzes.length,
  };
}

// ===========================================================================
// 4. Lessons (lwc createLesson / addItems / completeLesson)
// ===========================================================================

export interface CreateLessonInput {
  title: string;
  goal?: string;
  critique?: string;
  project?: string;
  tags?: string[];
}

/**
 * Create a live lesson. `cwd` is the project directory; `project` defaults to
 * its basename (doc/06: "les leçons portent `project` = basename(cwd)").
 */
export function createLesson(dir: string, input: CreateLessonInput, cwd: string): Lesson {
  if (!input.title) throw new Error('"title" is required.');
  const now = Date.now();
  return mutate(dir, (db) => {
    const lesson: Lesson = {
      id: newId("lesson"),
      title: input.title,
      goal: input.goal ?? "",
      critique: input.critique ?? "",
      tags: [...(input.tags ?? [])],
      project: input.project || path.basename(cwd),
      status: "live",
      createdAt: now,
      completedAt: null,
      updatedAt: now,
      summary: "",
      changes: [],
      concepts: [],
      notes: [],
    };
    db.lessons.push(lesson);
    logActivity(db, "lesson", now);
    return lesson;
  });
}

export interface FlashcardInput {
  front: string;
  back: string;
  tags?: string[];
}

export interface QuizInput {
  question: string;
  options: string[];
  answer_index: number;
  explanation?: string;
  tags?: string[];
  kind?: QuizKind;
}

export interface NoteInput {
  title: string;
  body: string;
}

export interface AddItemsInput {
  lesson_id: string;
  flashcards?: FlashcardInput[];
  quiz?: QuizInput[];
  notes?: NoteInput[];
  changes?: LessonChange[];
  summary?: string;
}

export interface AddItemsResult {
  cards: Card[];
  quizzes: Quiz[];
}

/** Build one flashcard; `dueIn` is the first due delay (a day, or 10 min for a miss). */
function makeCard(lessonId: string, input: FlashcardInput, now: number, dueIn: number = DAY_MS): Card {
  if (!input.front || !input.back) throw new Error('Each flashcard needs "front" and "back".');
  return {
    id: newId("card"),
    lessonId,
    front: input.front,
    back: input.back,
    tags: [...(input.tags ?? [])],
    ease: DEFAULT_EASE,
    interval: 0,
    reviews: 0,
    lapses: 0,
    createdAt: now,
    due: now + dueIn,
    lastReviewed: null,
    firstTry: null,
  };
}

/** Build one quiz; validation messages are lwc's (the model reads them). */
function makeQuiz(lessonId: string, input: QuizInput, now: number): Quiz {
  if (!input.question || !Array.isArray(input.options) || input.options.length < 2) {
    throw new Error('Each quiz item needs "question" and at least 2 "options".');
  }
  if (!Number.isInteger(input.answer_index) || input.answer_index < 0 || input.answer_index >= input.options.length) {
    throw new Error(`answer_index must be an integer between 0 and ${input.options.length - 1}.`);
  }
  const kind = input.kind ?? "check";
  if (!(QUIZ_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`kind must be one of: ${QUIZ_KINDS.join(", ")}`);
  }
  return {
    id: newId("quiz"),
    lessonId,
    kind,
    question: input.question,
    options: [...input.options],
    answerIndex: input.answer_index,
    explanation: input.explanation ?? "",
    tags: [...(input.tags ?? [])],
    createdAt: now,
    attempts: [],
  };
}

function makeNote(input: NoteInput, now: number): LessonNote {
  if (!input.title || !input.body) throw new Error('Each note needs "title" and "body".');
  return { id: newId("note"), title: input.title, body: input.body, createdAt: now };
}

function findLesson(db: DeckData, lessonId: string): Lesson {
  const lesson = db.lessons.find((l) => l.id === lessonId);
  if (!lesson) throw new Error(`Unknown lesson_id "${lessonId}". Call compagnon_lesson first.`);
  return lesson;
}

/** Append notes, cards and quizzes to a live lesson (lwc `add_learning_items`). */
export function addItems(dir: string, input: AddItemsInput): AddItemsResult {
  const now = Date.now();
  return mutate(dir, (db) => {
    const lesson = findLesson(db, input.lesson_id);
    lesson.notes = [...lesson.notes, ...(input.notes ?? []).map((note) => makeNote(note, now))];
    if (input.changes) lesson.changes = input.changes;
    if (input.summary) lesson.summary = input.summary;
    lesson.updatedAt = now;
    const cards = (input.flashcards ?? []).map((card) => makeCard(input.lesson_id, card, now));
    const quizzes = (input.quiz ?? []).map((quiz) => makeQuiz(input.lesson_id, quiz, now));
    db.cards.push(...cards);
    db.quizzes.push(...quizzes);
    return { cards, quizzes };
  });
}

export interface CompleteLessonInput {
  lesson_id: string;
  summary?: string;
  changes?: LessonChange[];
  concepts?: string[];
}

export interface MissedAnswer {
  question: string;
  chose: string;
  correct: string;
}

export interface CompleteLessonResult {
  lesson: Lesson;
  score: LessonScore;
  missed: MissedAnswer[];
  cards: number;
}

/**
 * Close a lesson and return its recap (doc/06 §Invariants: the recap renders a
 * partial score — a session that never answered everything still completes).
 */
export function completeLesson(dir: string, input: CompleteLessonInput): CompleteLessonResult {
  return mutate(dir, (db) => {
    const lesson = findLesson(db, input.lesson_id);
    if (input.summary) lesson.summary = input.summary;
    if (input.changes && input.changes.length > 0) lesson.changes = input.changes;
    if (input.concepts) lesson.concepts = [...input.concepts];
    const now = Date.now();
    lesson.status = "done";
    lesson.completedAt = now;
    lesson.updatedAt = now;
    const quizzes = db.quizzes.filter((q) => q.lessonId === input.lesson_id);
    return {
      lesson,
      score: lessonScore(db, input.lesson_id),
      missed: quizzes
        .filter((q) => q.attempts[0] && !q.attempts[0].correct)
        .map((q) => ({
          question: q.question,
          chose: q.options[q.attempts[0].chosen] ?? "",
          correct: q.options[q.answerIndex] ?? "",
        })),
      cards: db.cards.filter((c) => c.lessonId === input.lesson_id).length,
    };
  });
}

// ===========================================================================
// 5. Quiz grading and the report queue
// ===========================================================================

export interface AnswerQuizInput {
  quiz_id: string;
  chosen_index: number;
  /** Defaults to "agent"; the dashboard passes "dashboard". */
  source?: QuizSource;
}

export interface AnswerQuizResult {
  correct: boolean;
  chosen: string;
  correct_index: number;
  correct_answer: string;
  explanation: string;
  /** Id of the flashcard the miss created; `null` if none (or already created). */
  created_flashcard: string | null;
  lesson_score: LessonScore;
}

/**
 * Grade one answer — the ONLY grading path (the server and `compagnon_answer` both
 * call it). A missed question becomes a flashcard due in 10 minutes
 * (doc/06 §Grading), once per quiz: the card remembers `fromQuiz`, so a retry
 * never duplicates it.
 */
export function answerQuiz(dir: string, input: AnswerQuizInput): AnswerQuizResult {
  const now = Date.now();
  const source = input.source ?? "agent";
  return mutate(dir, (db) => {
    const quiz = db.quizzes.find((q) => q.id === input.quiz_id);
    if (!quiz) throw new Error(`Unknown quiz_id "${input.quiz_id}".`);
    if (!Number.isInteger(input.chosen_index) || input.chosen_index < 0 || input.chosen_index >= quiz.options.length) {
      throw new Error(`chosen_index must be between 0 and ${quiz.options.length - 1}.`);
    }
    const correct = input.chosen_index === quiz.answerIndex;
    // Dashboard answers are handed back to the agent later (takeUnreported).
    quiz.attempts.push({ at: now, chosen: input.chosen_index, correct, source, reported: source !== "dashboard" });
    if (quiz.attempts.length > MAX_ATTEMPTS) quiz.attempts = capAttempts(quiz.attempts);
    logActivity(db, correct ? "quiz_correct" : "quiz_wrong", now);

    const firstTry = quiz.attempts[0].correct;
    let missCard: Card | null = null;
    const alreadyCarded = db.cards.some((c) => c.fromQuiz === quiz.id);
    if (!correct && !alreadyCarded) {
      missCard = makeCard(
        quiz.lessonId,
        {
          front: quiz.question,
          back: `${quiz.options[quiz.answerIndex]}${quiz.explanation ? `\n\n${quiz.explanation}` : ""}`,
          tags: [...quiz.tags, MISSED_TAG],
        },
        now,
        LAPSE_DELAY_MS,
      );
      missCard.fromQuiz = quiz.id;
      missCard.firstTry = firstTry;
      db.cards.push(missCard);
    }
    return {
      correct,
      chosen: quiz.options[input.chosen_index],
      correct_index: quiz.answerIndex,
      correct_answer: quiz.options[quiz.answerIndex],
      explanation: quiz.explanation,
      created_flashcard: missCard ? missCard.id : null,
      lesson_score: lessonScore(db, quiz.lessonId),
    };
  });
}

export interface UnreportedAnswer {
  question: string;
  correct: boolean;
  chose: string;
  answer: string;
}

/**
 * Dashboard answers the agent has not heard about yet; marks them reported so
 * the same item is NEVER handed back twice (doc/06 §Deck: `takeUnreported()`).
 *
 * Deliberate deviation from lwc: the deck is written only when something was
 * actually reported. This runs in `before_agent_start`, and a no-op rewrite of
 * the deck must not be able to fail (read-only disk) on a turn that has nothing
 * to report — learning never blocks a session (doc/09, doc/10).
 */
export function takeUnreported(dir: string): UnreportedAnswer[] {
  return withDeckLock(dir, (): UnreportedAnswer[] => {
  const db = loadDeck(dir);
  const out: UnreportedAnswer[] = [];
  for (const quiz of db.quizzes) {
    for (const attempt of quiz.attempts) {
      if (attempt.reported !== false) continue;
      attempt.reported = true;
      out.push({
        question: quiz.question,
        correct: attempt.correct,
        chose: quiz.options[attempt.chosen] ?? "",
        answer: quiz.options[quiz.answerIndex] ?? "",
      });
    }
  }
  if (out.length > 0) saveDeck(db, dir);
  return out;
  });
}

// ===========================================================================
// 6. SM-2 (exact lwc `schedule`, due cards, grading)
// ===========================================================================

/**
 * Schedule `card` after `grade`, in place, and return it (lwc semantics).
 *
 * `again`  → lapses +1, interval 0, ease −0.2 (floor 1.3), due in 10 minutes.
 * `hard`   → interval ×1.2, ease −0.15.
 * `good`   → interval ×ease (1 day on a new card), ease unchanged.
 * `easy`   → interval ×ease×1.3 (3 days on a new card), ease +0.15.
 */
export function schedule(card: Card, grade: Grade, now: number = Date.now()): Card {
  const q = (GRADES as Record<string, number | undefined>)[grade];
  if (q === undefined) throw new Error("grade must be one of: again, hard, good, easy");
  card.reviews += 1;
  card.lastReviewed = now;
  if (q === 0) {
    card.lapses += 1;
    card.interval = 0;
    card.ease = Math.min(MAX_EASE, Math.max(MIN_EASE, card.ease - 0.2));
    card.due = now + LAPSE_DELAY_MS;
    return card;
  }
  const prev = card.interval;
  const next = prev === 0 ? [0, 1, 1, 3][q] : prev * [0, 1.2, card.ease, card.ease * 1.3][q];
  card.ease = Math.min(MAX_EASE, Math.max(MIN_EASE, card.ease + [0, -0.15, 0, 0.15][q]));
  card.interval = Math.min(MAX_INTERVAL_DAYS, Math.max(1, Math.round(next * 10) / 10));
  card.due = now + card.interval * DAY_MS;
  return card;
}

export interface DueCardsOptions {
  limit?: number;
  tag?: string;
  include_upcoming?: boolean;
  /** Clock override for tests; defaults to now. */
  now?: number;
}

/** Due cards, soonest first, tagged with their lesson title (lwc `get_due_cards`). */
export function dueCards(dir: string, opts: DueCardsOptions = {}): (Card & { lesson: string })[] {
  const db = loadDeck(dir);
  const now = opts.now ?? Date.now();
  const includeUpcoming = opts.include_upcoming ?? false;
  const limit = opts.limit ?? 20;
  return db.cards
    .filter((card) => (includeUpcoming || card.due <= now) && (!opts.tag || card.tags.includes(opts.tag)))
    .sort((a, b) => a.due - b.due)
    .slice(0, limit)
    .map((card) => ({ ...card, lesson: db.lessons.find((l) => l.id === card.lessonId)?.title ?? "" }));
}

export interface GradeCardInput {
  card_id: string;
  grade: Grade;
}

export interface GradeCardResult {
  card_id: string;
  /** ISO timestamp of the next review. */
  next_due: string;
  interval_days: number;
}

/** Grade one card in the deck and log the review (lwc `grade_card`). */
export function gradeCard(dir: string, input: GradeCardInput): GradeCardResult {
  const now = Date.now();
  return mutate(dir, (db) => {
    const card = db.cards.find((c) => c.id === input.card_id);
    if (!card) throw new Error(`Unknown card_id "${input.card_id}".`);
    schedule(card, input.grade, now);
    logActivity(db, "review", now);
    return { card_id: input.card_id, next_due: new Date(card.due).toISOString(), interval_days: card.interval };
  });
}

// ===========================================================================
// 7. Views: Live tab and Progress tab
// ===========================================================================

/**
 * One lesson as the Live tab needs it. The answer to a quiz is included ONLY
 * after the learner answered it — the invariant doc/06 makes a test must:
 * "la réponse correcte n'est jamais envoyée avant la réponse de l'utilisateur".
 */
function liveView(db: DeckData, lesson: Lesson): LiveLesson {
  const quizzes = db.quizzes
    .filter((q) => q.lessonId === lesson.id)
    .map((q) => {
      const first = q.attempts[0];
      return {
        id: q.id,
        kind: q.kind,
        question: q.question,
        options: q.options,
        createdAt: q.createdAt,
        answered: first
          ? { chosen: first.chosen, correct: first.correct, correctIndex: q.answerIndex, explanation: q.explanation }
          : null,
      };
    });
  return {
    ...lesson,
    notes: lesson.notes,
    quizzes,
    cards: db.cards.filter((c) => c.lessonId === lesson.id).length,
    score: lessonScore(db, lesson.id),
  };
}

/**
 * Lessons the Live tab shows: the newest lesson of EACH project, if it is in
 * progress or finished in the last 2 hours — several projects can be building
 * at once (doc/06 §Onglets, lwc `liveLessons`).
 */
export function liveLessons(dir: string, now: number = Date.now()): LiveLesson[] {
  const db = loadDeck(dir);
  const newest = new Map<string, Lesson>();
  for (const lesson of db.lessons) newest.set(lesson.project, lesson); // stored oldest first
  return [...newest.values()]
    .filter((l) => l.status !== "done" || now - (l.completedAt ?? 0) <= LIVE_WINDOW_MS)
    .sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))
    .map((l) => liveView(db, l));
}

/** Streak: consecutive days with activity; a skipped full day breaks it (lwc). */
function streak(db: DeckData, now: number): number {
  const days = new Set(db.activity.map((a) => a.day));
  let n = 0;
  let t = now;
  if (!days.has(dayKey(t))) t -= DAY_MS; // the streak survives until you skip a full day
  while (days.has(dayKey(t))) {
    n += 1;
    t -= DAY_MS;
  }
  return n;
}

/** Personal stats for the Progress charts (lwc `insights`, ported 1:1). */
export function insights(db: DeckData, now: number = Date.now()): Insights {
  const days: DayInsight[] = [];
  for (let i = 13; i >= 0; i--) days.push({ day: dayKey(now - i * DAY_MS), correct: 0, missed: 0, reviews: 0 });
  const byDay = new Map(days.map((d) => [d.day, d]));
  for (const entry of db.activity) {
    const day = byDay.get(entry.day);
    if (!day) continue;
    if (entry.kind === "quiz_correct") day.correct += 1;
    else if (entry.kind === "quiz_wrong") day.missed += 1;
    else if (entry.kind === "review") day.reviews += 1;
  }

  // Per topic: first-try accuracy (honest) and where you stand now (after retries).
  const byTag = new Map<string, TopicInsight>();
  const topic = (tag: string): TopicInsight => {
    let entry = byTag.get(tag);
    if (!entry) {
      entry = { tag, answered: 0, firstTry: 0, now: 0, cards: 0, lapses: 0, accuracy: 0 };
      byTag.set(tag, entry);
    }
    return entry;
  };
  for (const quiz of db.quizzes) {
    if (!quiz.attempts.length) continue;
    for (const tag of quiz.tags) {
      const entry = topic(tag);
      entry.answered += 1;
      if (quiz.attempts[0].correct) entry.firstTry += 1;
      if (quiz.attempts[quiz.attempts.length - 1].correct) entry.now += 1;
    }
  }
  for (const card of db.cards) {
    for (const tag of card.tags) {
      if (tag === MISSED_TAG) continue;
      const entry = topic(tag);
      entry.cards += 1;
      entry.lapses += card.lapses;
    }
  }
  const topics = [...byTag.values()]
    .filter((entry) => entry.answered > 0)
    .map((entry) => ({ ...entry, accuracy: Math.round((100 * entry.firstTry) / entry.answered) }))
    .sort((a, b) => a.accuracy - b.accuracy || b.answered - a.answered);

  const memory: MemoryBuckets = { new: 0, learning: 0, young: 0, mature: 0 };
  for (const card of db.cards) {
    if (!card.reviews) memory.new += 1;
    else if (card.interval < LEARNING_INTERVAL_DAYS) memory.learning += 1;
    else if (card.interval < MATURE_INTERVAL_DAYS) memory.young += 1;
    else memory.mature += 1;
  }

  const fixed = db.quizzes.filter(
    (q) => q.attempts.length > 1 && !q.attempts[0].correct && q.attempts[q.attempts.length - 1].correct,
  ).length;
  const concepts = new Set([...db.lessons.flatMap((l) => l.concepts), ...db.quizzes.flatMap((q) => q.tags)]);
  return {
    days,
    topics,
    memory,
    fixed,
    projects: new Set(db.lessons.map((l) => l.project)).size,
    concepts: concepts.size,
    answered14: days.reduce((n, d) => n + d.correct + d.missed, 0),
  };
}

/**
 * Progress summary shown by the widget and the Progress tab (lwc `progress`).
 * `mode` is intentionally absent: config.ts owns it (see the header).
 */
export function progress(dir: string, now: number = Date.now()): ProgressSummary {
  const db = loadDeck(dir);
  const firstTries = db.quizzes.filter((q) => q.attempts.length > 0).map((q) => q.attempts[0].correct);
  const weak = new Map<string, number>();
  const bump = (tag: string, n: number): void => {
    weak.set(tag, (weak.get(tag) ?? 0) + n);
  };
  for (const card of db.cards) for (const tag of card.tags) if (tag !== MISSED_TAG) bump(tag, card.lapses);
  for (const quiz of db.quizzes) {
    if (quiz.attempts[0] && !quiz.attempts[0].correct) for (const tag of quiz.tags) bump(tag, 1);
  }
  const weakest = [...weak.entries()]
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([tag]) => tag);
  return {
    lessons: db.lessons.length,
    cards: db.cards.length,
    cards_due: db.cards.filter((c) => c.due <= now).length,
    cards_mature: db.cards.filter((c) => c.interval >= MATURE_INTERVAL_DAYS).length,
    quizzes_answered: firstTries.length,
    first_try_accuracy: firstTries.length
      ? Math.round((100 * firstTries.filter(Boolean).length) / firstTries.length)
      : null,
    streak_days: streak(db, now),
    weakest_topics: weakest,
    insights: insights(db, now),
    recent_lessons: db.lessons
      .slice(-5)
      .reverse()
      .map((l) => ({ id: l.id, title: l.title, project: l.project, score: lessonScore(db, l.id) })),
  };
}

// ===========================================================================
// 8. Derived concepts (doc/06 §concepts.json)
// ===========================================================================

/** Two decimals, the precision doc/06 shows (`0.86`, `0.40`). */
function rate(successes: number, total: number): number {
  return Math.round((100 * successes) / total) / 100;
}

/**
 * Label every tag of the deck (cards AND quizzes, the `missed` tag itself
 * excluded) from the data alone (doc/06 §concepts — "les données d'abord, le
 * label ensuite"):
 *
 * - `shaky`   : ≥ 1 lapse, OR honest first-answer rate < 0.6.
 * - `solid`   : no card of the tag left in the learning zone (`interval < 3`),
 *               AND the tag's longest interval ≥ 21 days,
 *               AND first-answer rate ≥ 0.8.
 * - `exposed` : everything else — at least one card/quiz seen, never failed
 *               the first answer, fewer than 2 reviews (the "just met it"
 *               case), and the conservative fallback for a tag that is neither
 *               shaky nor mature yet: `solid` must be earned ("raise slowly").
 *
 * `firstTry` counts the first attempt of every tagged quiz AND every card that
 * carries a `firstTry` (miss-cards, our addition) whose quiz source no longer
 * exists — the quiz already carries that same first answer. `null` when nothing has been
 * answered — the `rate-limiting` example of doc/06. `since` is the number of
 * days since the tag's first card/quiz, so a fresh concept reads `since: 0`.
 *
 * Keys are sorted, so the flushed file is stable from one turn to the next.
 */
export function deriveConcepts(db: DeckData, now: number = Date.now()): Record<string, ConceptState> {
  const groups = new Map<string, { cards: Card[]; quizzes: Quiz[] }>();
  const group = (tag: string): { cards: Card[]; quizzes: Quiz[] } => {
    let entry = groups.get(tag);
    if (!entry) {
      entry = { cards: [], quizzes: [] };
      groups.set(tag, entry);
    }
    return entry;
  };
  for (const card of db.cards) for (const tag of card.tags) if (tag !== MISSED_TAG) group(tag).cards.push(card);
  for (const quiz of db.quizzes) for (const tag of quiz.tags) if (tag !== MISSED_TAG) group(tag).quizzes.push(quiz);
  const quizIds = new Set(db.quizzes.map((quiz) => quiz.id));

  const out: Record<string, ConceptState> = {};
  for (const tag of [...groups.keys()].sort()) {
    const { cards, quizzes } = group(tag);
    const lapses = cards.reduce((n, card) => n + card.lapses, 0);
    const maxInterval = cards.reduce((n, card) => Math.max(n, card.interval), 0);
    const learning = cards.some((card) => card.interval < LEARNING_INTERVAL_DAYS);
    const answers: boolean[] = [];
    for (const quiz of quizzes) {
      const first = quiz.attempts[0];
      if (first) answers.push(first.correct);
    }
    for (const card of cards) {
      // A miss-card mirrors its quiz's first answer: count it only when the
      // quiz source is gone, or the same answer would be weighted twice.
      if (card.firstTry === null) continue;
      if (card.fromQuiz !== undefined && quizIds.has(card.fromQuiz)) continue;
      answers.push(card.firstTry);
    }
    const firstTry = answers.length ? rate(answers.filter(Boolean).length, answers.length) : null;
    // First activity of the tag: its earliest card or quiz. A loop, not
    // Math.min(...spread): a mature deck can hold tens of thousands of cards.
    let firstAt = Number.POSITIVE_INFINITY;
    for (const card of cards) if (card.createdAt < firstAt) firstAt = card.createdAt;
    for (const quiz of quizzes) if (quiz.createdAt < firstAt) firstAt = quiz.createdAt;
    const since = Number.isFinite(firstAt) ? Math.max(0, Math.floor((now - firstAt) / DAY_MS)) : 0;
    let level: ConceptLevel;
    if (lapses > 0 || (firstTry !== null && firstTry < SHAKY_ACCURACY)) level = "shaky";
    else if (!learning && maxInterval >= MATURE_INTERVAL_DAYS && firstTry !== null && firstTry >= SOLID_ACCURACY) {
      level = "solid";
    } else level = "exposed";
    out[tag] = { level, since, firstTry, cards: cards.length, lapses };
  }
  return out;
}

/**
 * Flush the derived levels to `concepts.json` atomically. Best effort by
 * contract: this runs on `turn_end` and a failed flush must never break a turn
 * (the file is regenerated on the next turn).
 */
export function writeConcepts(dir: string, now: number = Date.now()): void {
  try {
    writeAtomic(conceptsFilePath(dir), `${JSON.stringify(deriveConcepts(loadDeck(dir), now), null, 2)}\n`);
  } catch {
    // Derived data: a failed flush is retried at the next turn_end.
  }
}
