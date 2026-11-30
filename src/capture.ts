/**
 * Proactive capture for pi-compagnon — a pure module.
 *
 * `turn_end` flush of what a turn mechanically DID (doc/09 §capture.ts,
 * doc/10 §Phase 4, doc/00 §"Mémoire honnête"): successful file mutations,
 * quizzes shown in the chat, an approved implementation step. No LLM, no
 * judgment, no paraphrase: the module moves counters and timestamps only.
 * The model stays the owner of `progress.md`; `captureNote()` merely renders
 * the optional one-line build entry for the glue to append (doc/03 §progress).
 *
 * Contract: doc/09 §capture.ts ("turn_end → progress.md + deck +
 * concepts.json"), doc/10 §Phase 4 ("flush par tour : mutations, quiz
 * ouverts, vu/validé"), doc/06 §Deck (`activity` feeds the Progress tab/the
 * 14-day chart) and doc/06 §concepts (the flush itself belongs to
 * `deck.ts`'s `writeConcepts`, already wired in index.ts).
 * Constraints (doc/09): pure — `node:*` built-ins plus the relative
 * `./deck.ts` (`loadDeck`/`saveDeck`, atomic save); no pi/TypeBox import, no
 * LLM, no side effect at import time, erasable-only TypeScript.
 *
 * Deliberate decisions (see tasks/p4a-report.md for the full list):
 * - **One `activity` entry per mutation, kind `"mutation"`**, capped at the
 *   same 5000 entries as `deck.ts`'s private `logActivity` (the function is
 *   not exported; this module mirrors its shape instead of changing deck.ts).
 * - **Paths come from the tool RESULT**, never from the assistant text: the
 *   first line that yields a path wins (`Successfully wrote to <path>`,
 *   `Successfully replaced 2 block(s) in <path>.`, `... in notes.md`, a bare
 *   path line, a `+++ b/<path>` diff header). A line that looks like code is
 *   ignored so a diff body cannot be mistaken for the mutated file. No path
 *   found → the mutation is still recorded with `path: ""` (the event is
 *   real; only its detail is missing). Exact duplicates — same tool AND same
 *   path — are collapsed, so one turn never counts the same result twice.
 * - **`Quiz.seen` and `Lesson.stepApprovedAt` are additive JSON fields**
 *   declared and normalized by `deck.ts`. Grading is untouched: `seen` means
 *   "presented", never "answered" (a quiz stays open while
 *   `attempts.length === 0`).
 * - **Newest live lesson** = the `status: "live"` lesson with the greatest
 *   `updatedAt` (fallback `createdAt`). A lesson finished less than 2 hours
 *   ago stays on the Live tab but is no longer "live" for an approval.
 * - **No write when nothing changed** — no mutation, no presented quiz, no
 *   validation: a no-op flush must not rewrite the deck (same reasoning as
 *   `takeUnreported`: a read-only disk must not fail a quiet turn).
 * - **Fail-open by contract**: `flushCapture` never throws; a failed save
 *   returns the zeroed result. Capture must never prevent a session from
 *   coding (doc/10 §Non-régressions).
 * - **UTC day keys**, exactly like `deck.ts` (`toISOString().slice(0, 10)`),
 *   so activity days and the 14-day chart agree on every timezone.
 * - **Injectable clock** (`CaptureInput.now`, `captureNote(..., now)`) for
 *   deterministic tests; the production callers use `Date.now()`.
 */

import { loadDeck, saveDeck, withDeckLock, logActivity, dayKey } from "./deck.ts";
import type { DeckData, Lesson } from "./deck.ts";

// ===========================================================================
// 1. Mutations collected from a turn's tool results
// ===========================================================================

/** Tools whose success changes a file (doc/10 §Phase 4 "mutations"). */
const MUTATION_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "replace",
  "replace_match",
  "insert",
  "copy",
  "move",
]);


/** `activity[].kind` for a successful file mutation (doc/06 §Progress). */
export const MUTATION_ACTIVITY_KIND = "mutation";

/** One successful file mutation of a turn. */
export interface TurnMutation {
  tool: string;
  /** Path extracted from the result; `""` when none was recognizable. */
  path: string;
  ok: boolean;
}

/** Result text of the current line must carry one of these to bind a bare filename. */
const SUMMARY_WORDS = /\b(?:wrote|written|write|saved|updated|replaced|inserted|copied|moved|edited|patched|modified|created|removed|deleted|file|path)\b/i;

/** `+++ b/src/a.ts` / `--- a/src/a.ts` unified-diff headers. */
const DIFF_HEADER = /^(?:\+\+\+|---)\s+[ab]\/(.+?)(?:\t.*)?$/;

/** Diff/body/code lines: never the mutation summary, so never a path source. */
const CODE_LINE = /^(?:const|let|var|function|class|import|export|return|if|for|while|switch|case|type|interface|def|from|package|#include|@|\/\/|\/\*|\*|@@|\+(?![+])|-(?!-))/;

/** Prose abbreviations that look like `name.ext` but are not files. */
const PROSE_ABBREVIATIONS: ReadonlySet<string> = new Set(["e.g", "i.e"]);

/** A path-ish token: optional root, segments, then a dot extension. */
const PATH_TOKEN = /(?:~\/|\.{1,2}\/|\/)?(?:[A-Za-z0-9_.@+-]+\/)*[A-Za-z0-9_.@+-]+\.[A-Za-z][A-Za-z0-9_+-]*/g;

/** Strip the punctuation a sentence puts after a path, never a real name. */
function cleanToken(token: string): string {
  return token.replace(/[.,;:)\]}'"`]+$/, "");
}

/** First path on one line (summary line, bare path line, or diff header). */
function pathFromLine(line: string): string | null {
  const diff = DIFF_HEADER.exec(line);
  if (diff) {
    const fromDiff = cleanToken(diff[1]);
    return fromDiff === "" ? null : fromDiff;
  }
  if (CODE_LINE.test(line) || line.includes("=>")) return null;

  let weak: string | null = null;
  for (const match of line.matchAll(PATH_TOKEN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const before = line.slice(0, start);
    const after = line.slice(start + raw.length);
    const token = cleanToken(raw);
    if (token === "" || token.startsWith("//") || before.endsWith("://")) continue;
    // A token with a separator is a path: it wins on the first line that has one.
    if (token.includes("/")) return token;
    // A bare `file.ts` is only a filename when it is not a dotted identifier
    // (`event.turnIndex(...)`) and the line reads like a mutation summary.
    if (
      weak === null &&
      !PROSE_ABBREVIATIONS.has(token.toLowerCase()) &&
      !after.startsWith("(") &&
      !after.startsWith("[")
    ) {
      weak = token;
    }
  }
  return weak !== null && SUMMARY_WORDS.test(line) ? weak : null;
}

/** File named by a tool result: the first line containing a path, else `""`. */
function extractPath(text: string): string {
  if (typeof text !== "string" || text === "") return "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "") continue;
    const found = pathFromLine(line);
    if (found !== null) return found;
  }
  return "";
}

/**
 * Successful mutations of a turn, in tool-result order.
 *
 * Only `write`/`edit`/`replace`/`replace_match`/`insert`/`copy`/`move` count;
 * an errored result never does (a failed write changed nothing). The path is
 * read from the result text, never from the model's prose. Exact duplicates
 * (same tool, same path — a retried result) are collapsed.
 */
export function collectMutations(
  toolResults: { toolName: string; isError?: boolean; text: string }[],
): TurnMutation[] {
  const out: TurnMutation[] = [];
  if (!Array.isArray(toolResults)) return out;
  const seen = new Set<string>();
  for (const result of toolResults) {
    if (!result || result.isError === true) continue;
    const tool = typeof result.toolName === "string" ? result.toolName.trim().toLowerCase() : "";
    if (!MUTATION_TOOLS.has(tool)) continue;
    // A tool result can carry a giant single-line payload (audit V11): the
    // mutation path lives at the start of the result, so cap the input
    // BEFORE any O(n²) path scan — a turn never blocks on capture.
    const raw = typeof result.text === "string" ? result.text.slice(0, 8192) : "";
    const file = extractPath(raw);
    const key = `${tool}\u0000${file}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ tool, path: file, ok: true });
  }
  return out;
}

// ===========================================================================
// 2. Turn flush into the global deck
// ===========================================================================

/** What one turn hands to the flush (the glue collects it on `turn_end`). */
export interface CaptureInput {
  /** Successful mutations of the turn (`collectMutations`). */
  mutations: TurnMutation[];
  /** Ids of the quizzes shown in the chat this turn. */
  presentedQuizIds: string[];
  /** An implementation checkpoint was approved this turn. */
  validated: boolean;
  /** Project basename (cwd) the approval belongs to; omit to accept any project. */
  project?: string;
  /** Clock override for tests; defaults to `Date.now()`. */
  now?: number;
}

/** What the flush recorded (all-empty on a failed/quiet flush). */
export interface CaptureResult {
  /** Mutation activity entries logged. */
  recorded: number;
  /** Presented quiz ids actually found in the deck (marked `seen`). */
  quizSeen: string[];
  /** Live lesson stamped with `stepApprovedAt`, if any. */
  lessonTouched: string | null;
  /** Present and `false` only when the flush could not be persisted. */
  ok?: boolean;
}

/** Newest lesson still in progress (done lessons are not live for an approval). */
function newestLiveLesson(db: DeckData, project?: string): Lesson | null {
  let best: Lesson | null = null;
  for (const lesson of db.lessons) {
    if (lesson.status !== "live") continue;
    if (project !== undefined && lesson.project !== project) continue;
    if (!best) {
      best = lesson;
      continue;
    }
    const at = lesson.updatedAt || lesson.createdAt;
    const bestAt = best.updatedAt || best.createdAt;
    if (at >= bestAt) best = lesson;
  }
  return best;
}

/**
 * Flush one turn into `deck.json`:
 * - every mutation becomes an `activity` entry (kind `"mutation"`), so the
 *   Progress tab's streak and 14-day view count real build work;
 * - every presented quiz is marked `seen: true` (it stays OPEN: attempts are
 *   untouched, and only an answer closes it);
 * - when an implementation checkpoint was approved, the newest live lesson
 *   gets `stepApprovedAt = now`.
 *
 * Atomic save (deck.ts pattern: fully written temp file + rename), and never
 * throws: a failed flush returns the zeroed result and the next turn retries.
 */
export function flushCapture(deckDir: string, input: CaptureInput): CaptureResult {
  const empty: CaptureResult = { recorded: 0, quizSeen: [], lessonTouched: null };
  try {
    const now = input.now ?? Date.now();
    const mutations = Array.isArray(input.mutations) ? input.mutations : [];
    const presented = Array.isArray(input.presentedQuizIds)
      ? input.presentedQuizIds.filter((id) => typeof id === "string" && id !== "")
      : [];
    const project = typeof input.project === "string" && input.project !== "" ? input.project : undefined;
    // Audit externe F2 : read-modify-write du deck GLOBAL → verrou consultatif.
    return withDeckLock(deckDir, (): CaptureResult => {
    const db = loadDeck(deckDir);
    let changed = false;

    for (let i = 0; i < mutations.length; i += 1) {
      logActivity(db, MUTATION_ACTIVITY_KIND, now);
      changed = true;
    }

    const quizSeen: string[] = [];
    if (presented.length > 0) {
      const wanted = new Set(presented);
      for (const quiz of db.quizzes) {
        if (!wanted.has(quiz.id)) continue;
        if (quiz.seen !== true) {
          quiz.seen = true;
          changed = true;
        }
        if (!quizSeen.includes(quiz.id)) quizSeen.push(quiz.id);
      }
    }

    let lessonTouched: string | null = null;
    if (input.validated === true) {
      const lesson = newestLiveLesson(db, project);
      if (lesson) {
        lesson.stepApprovedAt = now;
        lessonTouched = lesson.id;
        changed = true;
      }
    }

    if (changed) saveDeck(db, deckDir);
    return { recorded: mutations.length, quizSeen, lessonTouched };
    });
  } catch {
    return { ...empty, ok: false };
  }
}

// ===========================================================================
// 3. Optional mechanical progress.md line
// ===========================================================================

/**
 * One dated line for `.compagnon/progress.md`, or `null` when the turn did
 * not touch a file:
 *
 *     YYYY-MM-DD · build · 3 file(s): src/a.ts, src/b.ts, docs/c.md
 *
 * Mechanical on purpose (doc/03 §progress: the model owns the file, the
 * entry is a fact): at most three distinct paths are named, the count is the
 * number of mutations. Writing the line is the glue's decision (`index.ts`),
 * never this module's — a pure function cannot append to a file.
 */
export function captureNote(mutations: TurnMutation[], now: number = Date.now()): string | null {
  if (!Array.isArray(mutations) || mutations.length === 0) return null;
  const paths: string[] = [];
  for (const mutation of mutations) {
    const value = mutation && typeof mutation.path === "string" ? mutation.path.trim() : "";
    if (value !== "" && !paths.includes(value)) paths.push(value);
  }
  const shown = paths.slice(0, 3);
  const detail = shown.length > 0 ? `: ${shown.join(", ")}` : "";
  return `${dayKey(now)} · build · ${mutations.length} file(s)${detail}`;
}


// ===========================================================================
// Build log (audit externe F3)
// ===========================================================================

/**
 * Fusionne `line` dans la section « ## Build log » de `text` (max `max`
 * entrées, les plus récentes). Le titre doit être une LIGNE EXACTE : un
 * « ## Build logs » ou « ## Build log archive » de l'apprenant n'est ni
 * renommé ni vidé — sans ligne exacte, la section est ajoutée en fin de
 * fichier. La section s'arrête au prochain titre : les sections suivantes
 * (ex. « ## Pending decision ») sont réattachées intactes. Pure : aucun fs,
 * directement testable.
 */
export function mergeBuildLog(text: string, line: string, max: number): string {
	const section = "## Build log";
	const entry = `- ${line}`;
	const limit = Number.isFinite(max) ? Math.max(1, Math.floor(max)) : 1;
	const lines = text.split("\n");
	let at = -1;
	for (let i = lines.length - 1; i >= 0; i -= 1) {
		if (lines[i].trim() === section) {
			at = i;
			break;
		}
	}
	if (at >= 0) {
		let end = lines.length;
		for (let i = at + 1; i < lines.length; i += 1) {
			if (/^#{1,6}\s/.test(lines[i])) {
				end = i;
				break;
			}
		}
		const before = lines.slice(0, at);
		const oldBullets = lines.slice(at + 1, end).filter((l) => l.startsWith("- "));
		const kept = [...oldBullets, entry].slice(-limit);
		const head = `${before.join("\n").replace(/\s+$/, "")}\n\n${section}\n\n${kept.join("\n")}`;
		const tail = lines.slice(end).join("\n").replace(/\s+$/, "");
		return tail === "" ? `${head}\n` : `${head}\n\n${tail}\n`;
	}
	return `${text.replace(/\s*$/, "")}\n\n${section}\n\n${entry}\n`;
}
