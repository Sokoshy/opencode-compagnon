/**
 * Phase 5 capture glue — testable, no LLM.
 *
 * Turns OpenCode tool results and session events into the pure capture calls:
 * per-session mutation buffer (`execute.after`), one flush per drained turn
 * (`session.step.ended` / `session.execution.succeeded`), optional residual
 * flush + due-card reminder (`session.idle`). Every entry point is fail-open:
 * learning never blocks a session.
 */

import path from "node:path";

import {
  captureNote,
  collectMutations,
  flushCapture,
  type CaptureResult,
  type TurnMutation,
} from "./capture.ts";
import { compagnonDir } from "./config.ts";
import { dueCards, progress, writeConcepts, type UnreportedAnswer } from "./deck.ts";
import { appendBuildLog } from "./build-log.ts";
import { discoverStateDir } from "./state.ts";

// ---------------------------------------------------------------------------
// Dashboard quiz report (Phase 1/5 coherence)
// ---------------------------------------------------------------------------

/** One mechanical line for `takeUnreported` rows; same wording as pi. */
export function formatQuizReport(unreported: ReadonlyArray<UnreportedAnswer>): string {
  const rows = Array.isArray(unreported) ? unreported : [];
  const correct = rows.filter((row) => row && row.correct === true).length;
  const missed = rows.filter((row) => row && row.correct !== true);
  const missedLine =
    missed.length > 0
      ? ` Missed: ${missed.map((row) => `"${row.question}"`).join("; ")} → clarify each in ONE phrase.`
      : "";
  return `Dashboard quiz report (${rows.length} answer${rows.length > 1 ? "s" : ""}: ${correct} correct).${missedLine}`;
}

// ---------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------

const MAX_RESULT_TEXT = 8192;

function clipResultText(text: string): string {
  return text.length > MAX_RESULT_TEXT ? text.slice(0, MAX_RESULT_TEXT) : text;
}

/** `patch` is OpenCode's alias of the `edit` write tool. */
export function canonicalCaptureTool(tool: string): string {
  if (typeof tool !== "string") return "";
  const trimmed = tool.trim();
  return trimmed.toLowerCase() === "patch" ? "edit" : trimmed;
}

/**
 * Best-effort text of a `Tool.Result`: direct string, `content` string, text
 * parts concatenated, else `output`. Bounded to 8192 chars.
 */
export function resultText(result: unknown): string {
  try {
    if (typeof result === "string") return clipResultText(result);
    if (result === null || typeof result !== "object") return "";
    const r = result as { content?: unknown; output?: unknown };
    if (typeof r.content === "string") return clipResultText(r.content);
    if (Array.isArray(r.content)) {
      const parts: string[] = [];
      for (const part of r.content) {
        if (part === null || typeof part !== "object") continue;
        const p = part as { type?: unknown; text?: unknown };
        if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
      }
      const text = parts.join("");
      if (text !== "") return clipResultText(text);
    }
    if (typeof r.output === "string") return clipResultText(r.output);
    return "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Presented quiz ids (assistant text, best effort)
// ---------------------------------------------------------------------------

const QUIZ_ID_RE = /quiz_[a-z0-9]+/g;
const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_CHARS = 1_000_000;

/**
 * Collect `quiz_[a-z0-9]+` ids from session messages, deduplicated.
 * When `assistantMessageID` matches one or more messages, only those are
 * scanned; otherwise every provided message is scanned. Depth and total string
 * budget are bounded, and any unknown shape yields `[]` (never throws).
 */
export function extractPresentedQuizIds(messages: unknown, assistantMessageID?: string): string[] {
  try {
    if (!Array.isArray(messages)) return [];
    let roots: unknown[] = messages;
    if (typeof assistantMessageID === "string" && assistantMessageID !== "") {
      const matching = messages.filter(
        (message) =>
          message !== null &&
          typeof message === "object" &&
          (message as { id?: unknown }).id === assistantMessageID,
      );
      if (matching.length > 0) roots = matching;
    }

    const ids: string[] = [];
    const seen = new Set<string>();
    let budget = MAX_SCAN_CHARS;
    const visit = (value: unknown, depth: number): void => {
      if (budget <= 0 || depth > MAX_SCAN_DEPTH) return;
      if (typeof value === "string") {
        const text = value.length > budget ? value.slice(0, budget) : value;
        budget -= text.length;
        const re = new RegExp(QUIZ_ID_RE.source, "g");
        for (const match of text.matchAll(re)) {
          const id = match[0];
          if (!seen.has(id)) {
            seen.add(id);
            ids.push(id);
          }
        }
        return;
      }
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const item of value) visit(item, depth + 1);
        return;
      }
      for (const item of Object.values(value as Record<string, unknown>)) visit(item, depth + 1);
    };
    for (const root of roots) visit(root, 0);
    return ids;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Per-session turn buffer
// ---------------------------------------------------------------------------

export interface TurnBuffer {
  /** Record a completed tool result; error/off/non-capture tools are ignored. */
  record(sessionID: string, tool: string, status: string, result: unknown): void;
  /** Remove and return the session's mutations (empty when none). */
  drain(sessionID: string): TurnMutation[];
  /** Drop every session buffer (cleanup). */
  clear(): void;
}

interface TurnEntry {
  mutations: TurnMutation[];
}

/** Memory-only per-session mutation buffer; exact tool+path duplicates collapse. */
export function createTurnBuffer(isOff: (sid: string) => boolean = () => false): TurnBuffer {
  const entries = new Map<string, TurnEntry>();
  return {
    record(sessionID: string, tool: string, status: string, result: unknown): void {
      try {
        if (typeof sessionID !== "string" || sessionID === "") return;
        if (status !== "completed") return;
        if (isOff(sessionID)) return;
        const mutations = collectMutations([
          { toolName: canonicalCaptureTool(tool), text: resultText(result) },
        ]);
        if (mutations.length === 0) return;
        let entry = entries.get(sessionID);
        if (!entry) {
          entry = { mutations: [] };
          entries.set(sessionID, entry);
        }
        for (const mutation of mutations) {
          const duplicate = entry.mutations.some(
            (seen) => seen.tool === mutation.tool && seen.path === mutation.path,
          );
          if (!duplicate) entry.mutations.push(mutation);
        }
      } catch {
        // capture never breaks a tool call
      }
    },
    drain(sessionID: string): TurnMutation[] {
      try {
        const entry = entries.get(sessionID);
        if (!entry) return [];
        entries.delete(sessionID);
        return entry.mutations.slice();
      } catch {
        return [];
      }
    },
    clear(): void {
      try {
        entries.clear();
      } catch {
        // already clear
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Turn flush
// ---------------------------------------------------------------------------

/** Minimal approval surface used by the flush (Phase 2 controller). */
export interface FlushApproval {
  readonly stepApprovedThisTurn: boolean;
  newTurn(): void;
  readonly isOff?: (sid: string) => boolean;
}

export interface FlushSessionDeps {
  buffer: TurnBuffer;
  approval: FlushApproval;
  cwd: string;
  presentedQuizIds?: string[];
  now?: number;
  isOff?: (sid: string) => boolean;
  /** Phase 6: never capture a builder child session. */
  isBuilderSession?: (sid: string) => boolean;
}

/**
 * Drain one session buffer and flush it once: deck activity / presented
 * quizzes / approved step, then derived concepts and the mechanical build-log
 * line. Empty buffers are a no-op (no deck rewrite). Never throws.
 */
export function flushSession(sessionID: string, deps: FlushSessionDeps): CaptureResult | null {
  try {
    if (!deps || typeof sessionID !== "string" || sessionID === "") return null;
    const isOff = deps.isOff ?? deps.approval?.isOff;
    if (typeof isOff === "function" && isOff(sessionID)) return null;
    if (typeof deps.isBuilderSession === "function" && deps.isBuilderSession(sessionID)) return null;

    const mutations = deps.buffer.drain(sessionID);
    const presented = Array.isArray(deps.presentedQuizIds)
      ? deps.presentedQuizIds.filter((id) => typeof id === "string" && id !== "")
      : [];
    const validated = deps.approval?.stepApprovedThisTurn === true;
    if (mutations.length === 0 && presented.length === 0 && !validated) return null;

    const now = typeof deps.now === "number" && Number.isFinite(deps.now) ? deps.now : Date.now();
    const dir = compagnonDir();
    const result = flushCapture(dir, {
      mutations,
      presentedQuizIds: presented,
      validated,
      now,
    });
    try {
      deps.approval.newTurn();
    } catch {
      // turn flags are best effort
    }
    writeConcepts(dir, now);
    const note = captureNote(mutations, now);
    if (note) {
      const stateDir = discoverStateDir(deps.cwd);
      if (stateDir) appendBuildLog(path.join(stateDir.dir, "progress.md"), note);
    }
    return result;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Due-card reminder (one synthetic per session; never a quiz)
// ---------------------------------------------------------------------------

export interface DueReminderDeps {
  isOff: (sid: string) => boolean;
  config: { mode: string };
  /** Phase 6: never remind inside a builder child session. */
  isBuilderSession?: (sid: string) => boolean;
  ctx: {
    session: {
      synthetic(input: {
        sessionID: string;
        text: string;
        description?: string;
        resume?: boolean;
      }): unknown;
    };
  };
}

export type DueReminder = (sessionID: string, deps: DueReminderDeps) => Promise<boolean>;

async function remindWith(
  reminded: Set<string>,
  sessionID: string,
  deps: DueReminderDeps,
): Promise<boolean> {
  try {
    if (typeof sessionID !== "string" || sessionID === "") return false;
    if (deps.isOff(sessionID)) return false;
    if (typeof deps.isBuilderSession === "function" && deps.isBuilderSession(sessionID)) return false;
    if (deps.config.mode === "off") return false;
    if (reminded.has(sessionID)) return false;
    const dir = compagnonDir();
    if (dueCards(dir, { limit: 1 }).length === 0) return false;
    const n = progress(dir).cards_due;
    await deps.ctx.session.synthetic({
      sessionID,
      text: `${n} card${n === 1 ? "" : "s"} due in the dashboard (Review).`,
      description: "compagnon-due-reminder",
      resume: false,
    });
    reminded.add(sessionID); // only after a successful synthetic
    return true;
  } catch {
    return false;
  }
}

/** Per-plugin-instance reminder state (one synthetic per session). */
export function createDueReminder(): DueReminder {
  const reminded = new Set<string>();
  return (sessionID, deps) => remindWith(reminded, sessionID, deps);
}

/** Default-state reminder; keyed by the caller context so tests stay isolated. */
const defaultReminded = new WeakMap<object, Set<string>>();

function reminderKey(deps: DueReminderDeps): object {
  const ctx = deps?.ctx;
  if (ctx !== null && (typeof ctx === "object" || typeof ctx === "function")) {
    return ctx as object;
  }
  return deps as unknown as object;
}

export async function dueReminder(sessionID: string, deps: DueReminderDeps): Promise<boolean> {
  try {
    const key = reminderKey(deps);
    let reminded = defaultReminded.get(key);
    if (!reminded) {
      reminded = new Set<string>();
      defaultReminded.set(key, reminded);
    }
    return await remindWith(reminded, sessionID, deps);
  } catch {
    return false;
  }
}
