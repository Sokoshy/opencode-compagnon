/**
 * compagnon — Phase 2 question + exact implementation-checkpoint approval.
 *
 * Native `question` tool ONLY (`QUESTION_TOOL_NAME`); never register
 * native `question`, never wrap `ctx.tool.transform`, never nest `question`
 * in `execute`, never `ctx.session.command("question")`, no permission call.
 *
 * Approval contract (exact, no inference):
 * - `form.created` is never an approval; it identifies the question form
 *   (`data.form.id`, `data.form.metadata.kind === "question"`, optional
 *   `data.form.metadata.tool.id`). `formRepliedIsApproval(event, allowedFormIds)`
 *   requires the replied form id to be in the set when one is provided.
 * - `form.replied` (`event.data.answer`, `Form.Answer`): NOT approval on
 *   `form.created`, `form.cancelled`, pending/restart/compact, silence,
 *   `"continue"`, `Discuss`, `Confirm and continue`, `Type something.`,
 *   `CUSTOM_OPTION_LABEL`, `Present this step`, `Present this step →
 *   Implement this step`, custom text, `FALLBACK_TEXT`, empty `{}`, numbers,
 *   booleans, arrays (no multiselect), `status:"pending"`, `status:"cancelled"`,
 *   `status:"error"`. Requires
 *   `Object.values(answer).some(v => v === "Implement this step")`.
 * - approval value is EXACTLY `"Implement this step"` (`IMPLEMENT_THIS_STEP`);
 *   not `"Implement"`, not `"Present this step"`, not `"Present this step →
 *   Implement this step"`, not lowercase, no trim. `Form.Option.value` real
 *   value other than `"Implement this step"` cannot prove.
 * - `execute.after` `event.tool==="question"` + `event.status==="completed"`
 *   + real `event.result` + `isQuestionApprovalResult(result)`. No
 *   `status:"error"`, no completed-alone, no `event.input`, no `event.id` as
 *   form ID, no invented event fields. No bare `answer`, no `value`, no
 *   `selected`, no `choice`. Native `output.answers` / `metadata.answers`
 *   (`string[][]`) are flattened over string arrays only and require the exact
 *   value; `output`/`content` strings and text parts stay exact. If native
 *   `question` shape cannot prove, no approval; rely on `form.replied`.
 *   `status==="error"` no. no error event.
 * - `form.replied` + `execute.after` dedupe: `approvalKeys`; `approveOnce`
 *   `form:${id}` / `question:${event.id}`; exact key only; no correlating
 *   invented IDs; `approvalEpoch`; `approvedOnce`. When `form.created` carries
 *   `metadata.tool.id`, `questionFormApprovalKey` yields the same
 *   `question:<tool.id>` key as `execute.after`, so both channels dedupe.
 *
 * Approval action `approveImplementationCheckpoint(sid, payload)`:
 * - `isOff(sid)` → `false`.
 * - `payload` may be a step string or `{ step: string }`.
 * - With at least one approval listener (Phase 6 builder wired), notify it with
 *   `(sid, step)` and do NOT grant the parent `approveStep` budget (gate stays
 *   armed, budget 0); without a listener, fallback `approveStep(gateFor(sid))`.
 *   `gateFor` is the caller's per-session memory-only state (a bare `GateState`
 *   is accepted for compatibility). not permission; not ship; not setEnabled; not persisted.
 *   `MUTATION_BUDGET = 10`.
 * - Per-session flags: `stepApproved(sid) = true`; `approvedThisTurn = true`;
 *   `approvalEpoch++`; `approvedKeys`; `approvalListeners` notified once.
 *   `onApproval(callback)` returns unsubscribe; `newTurn(sid?)`,
 *   `consumeStep(sid)` and `clearSession(sid)` only touch that session
 *   (no-arg `newTurn()` resets all sessions for compatibility).
 * - No `ctx.session.synthetic`. No permission call.
 *
 * Pending/restart/compact: `buildRestoreMessage`, `COMPACT_INSTRUCTIONS`,
 * `hasPendingDecision`, `RESTORE`, pending re-present; restart/compact/pending
 * never approval; no `ctx.session.synthetic`; no session_created/session_compact
 * resetting approvals; no approval from `ctx.session.context`.
 *
 * no-op off `offSessions` `isOff(sid)`: `execute.after`, `form.*`, `approve`,
 * `context`, prompt, compaction, `approvalListeners`; `approved` → `false`.
 *
 * `Present this step → Implement this step` exact; `Present this step` is
 * heading/prompt before `Implement this step`, NOT approval;
 * `Confirm and continue` + `Discuss`; `Confirm and continue` no write budget;
 * only `Implement this step` approves the step (builder, or budget fallback); `Implementation
 * checkpoint`. `Confirm and continue`, `Discuss`.
 *
 * `CUSTOM_OPTION_LABEL = "Type something."`; `MAX_HEADER_LENGTH = 12`;
 * `MIN_OPTIONS = 2`, `MAX_OPTIONS = 4`; one question; 2-4 short options; no
 * preselect; `Discuss`. Fallback headless numbered text `FALLBACK_TEXT`;
 * no fallback text counts as response; cancel/dismiss = no approval.
 *
 * `QUESTION_TOOL_NAME = "question"`. `QUESTION_SKILL_GUIDELINES` +
 * `QUESTION_SYSTEM` + skill content via `ctx.skill.transform` description +
 * `ctx.session.hook("context")` system; native `question` contract.
 */

import { approveStep, createGateState, MUTATION_BUDGET, type GateState } from "./gate.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Native question tool name; native `question`. */
export const QUESTION_TOOL_NAME = "question";

/** Heading/prompt label before `Implement this step`; NOT approval. */
export const PRESENT_THIS_STEP = "Present this step";

/** Exact approval value; nothing else approves. */
export const IMPLEMENT_THIS_STEP = "Implement this step";

/** Exact combined label `Present this step → Implement this step`. */
export const PRESENT_TO_IMPLEMENT = `${PRESENT_THIS_STEP} → ${IMPLEMENT_THIS_STEP}`;

/** Design confirmation; NOT write budget, NOT approval. */
export const CONFIRM_AND_CONTINUE = "Confirm and continue";

/** Discussion option; NOT approval. */
export const DISCUSS = "Discuss";

/** Native custom-option label; custom text NOT approval. */
export const CUSTOM_OPTION_LABEL = "Type something.";

/** Max header length for native `question`. */
export const MAX_HEADER_LENGTH = 12;

/** Min options per native `question`. */
export const MIN_OPTIONS = 2;

/** Max options per native `question`. */
export const MAX_OPTIONS = 4;

/** `Implementation checkpoint`. */
export const IMPLEMENTATION_CHECKPOINT = "Implementation checkpoint";

/**
 * Headless fallback: numbered text, end turn, explicit reply; no fallback
 * text counts as response; cancel/dismiss no approval; pending/restart/compact
 * no approval. French source; English contract labels unchanged.
 */
export const FALLBACK_TEXT =
  "Pose la question en texte avec options numérotées, termine ton tour et attends la réponse explicite ; " +
  "aucun texte de fallback ne compte comme réponse ; cancel/dismiss=pas approbation ; " +
  "pending/restart/compact≠approbation";

/** Skill guidelines; → description + system + skill content. */
export const QUESTION_SKILL_GUIDELINES = [
  `Use the native \`${QUESTION_TOOL_NAME}\` tool.`,
  "One question per call; 2–4 short options with brief descriptions; header ≤ 12 characters; no preselected option.",
  `Implementation checkpoint: heading \`${PRESENT_THIS_STEP}\`, exact \`${PRESENT_TO_IMPLEMENT}\`;`,
  `approve only on an answer value exactly \`${IMPLEMENT_THIS_STEP}\`.`,
  `\`${CONFIRM_AND_CONTINUE}\` (design) gives no write budget; \`${DISCUSS}\`; \`${CUSTOM_OPTION_LABEL}\`.`,
  `Only \`${IMPLEMENT_THIS_STEP}\` at an Implementation checkpoint authorizes budget+builder.`,
  `\`${PRESENT_THIS_STEP}\` is a heading before \`${IMPLEMENT_THIS_STEP}\`, not approval.`,
  `Headless fallback (\`${FALLBACK_TEXT}\`); no fallback text counts as response; cancel/dismiss no approval; pending/restart/compact no approval.`,
].join(" ");

/** `ctx.session.hook("context")` system addition (no-op inactive/off). */
export const QUESTION_SYSTEM = [
  `compagnon native \`${QUESTION_TOOL_NAME}\` question contract:`,
  QUESTION_SKILL_GUIDELINES,
  `A pending ${IMPLEMENTATION_CHECKPOINT} is NOT approval; restart/compact/pending never approve; re-present pending.`,
].join(" ");

// ---------------------------------------------------------------------------
// Pure predicates
// ---------------------------------------------------------------------------

/** Exact `Form.Answer` check: `Object.values(answer).some(v => v === "Implement this step")`; no array. */
export function isQuestionApproval(answer: unknown): boolean {
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return false;
  for (const value of Object.values(answer as Record<string, unknown>)) {
    if (value === IMPLEMENT_THIS_STEP) return true;
  }
  return false;
}

/** One `Tool.Content` text part whose `text` is exactly `Implement this step`. */
function contentPartIsImplement(part: unknown): boolean {
  if (part === null || typeof part !== "object" || Array.isArray(part)) return false;
  const p = part as { type?: unknown; text?: unknown };
  return p.type === "text" && p.text === IMPLEMENT_THIS_STEP;
}

/** Flatten string arrays only; accept any exact `Implement this step` candidate. */
function stringArraysContainImplement(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  const stack: unknown[] = [...value];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "string") {
      if (item === IMPLEMENT_THIS_STEP) return true;
    } else if (Array.isArray(item)) {
      stack.push(...item);
    }
  }
  return false;
}

/** Native `{ answers: string[][] }` shape; bare strings are not answers. */
function answersContainImplement(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return stringArraysContainImplement((value as { answers?: unknown }).answers);
}

/**
 * `execute.after` `Tool.Result` proof. Search `result.output` (string exact or
 * `{answers: string[][]}`), `result.content` (string exact / `{type:"text",text}`
 * exact), `result.metadata` (exact `"Implement this step"` or
 * `{answers: string[][]}`), `result` itself if string. No bare
 * `answer`/`answers`/`value`/`selected`/`choice`. No approval on completed-alone.
 */
export function isQuestionApprovalResult(result: unknown): boolean {
  if (typeof result === "string") return result === IMPLEMENT_THIS_STEP;
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false;
  const r = result as { output?: unknown; content?: unknown; metadata?: unknown };

  // output string exact / native output.answers
  if (r.output === IMPLEMENT_THIS_STEP) return true;
  if (answersContainImplement(r.output)) return true;

  // content string exact
  if (r.content === IMPLEMENT_THIS_STEP) return true;
  // content text exact (Tool.Content[] `{type:"text",text}`)
  if (Array.isArray(r.content) && r.content.some(contentPartIsImplement)) return true;

  // metadata contains exact `Implement this step` / native metadata.answers
  const md = r.metadata;
  if (md !== null && typeof md === "object" && !Array.isArray(md)) {
    if (answersContainImplement(md)) return true;
    for (const value of Object.values(md as Record<string, unknown>)) {
      if (value === IMPLEMENT_THIS_STEP) return true;
    }
  }

  return false;
}

/** Native `input.questions[0].question` first, legacy `input.question` second. */
export function questionTextFromInput(input: unknown): string | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return undefined;
  const value = input as { questions?: unknown; question?: unknown };
  if (Array.isArray(value.questions) && value.questions.length > 0) {
    const first = value.questions[0];
    if (first !== null && typeof first === "object" && !Array.isArray(first)) {
      const question = (first as { question?: unknown }).question;
      if (typeof question === "string" && question !== "") return question;
    }
  }
  return typeof value.question === "string" && value.question !== "" ? value.question : undefined;
}

// ---------------------------------------------------------------------------
// Approval keys + dedupe
// ---------------------------------------------------------------------------

/** `form:${id}`. */
export function formApprovalKey(id: string): string {
  return `form:${id}`;
}

/** `question:${event.id}`; also the unified key for `form.created`'s `tool.id`. */
export function questionApprovalKey(id: string): string {
  return `question:${id}`;
}

/**
 * Unified dedupe key `question:<form.created metadata.tool.id>`; null when the
 * created form does not carry a tool id. Use it for `form.replied` and the
 * matching `execute.after` so both channels share one key.
 */
export function questionFormApprovalKey(event: unknown): string | null {
  const toolId = questionFormToolId(event);
  return toolId === undefined ? null : questionApprovalKey(toolId);
}

/** `approveOnce` pure dedupe: add `key` once; no `MUTATION_BUDGET` change. */
export function approveOnce(keys: Set<string>, key: string): boolean {
  if (keys.has(key)) return false;
  keys.add(key);
  return true;
}

// ---------------------------------------------------------------------------
// Approval controller (memory only; no persistence; no permission call)
// ---------------------------------------------------------------------------

export type ApprovalListener = (sid: string, step: string) => void;

/** Per-session gate accessor; `createQuestionApproval` normalizes a bare state to this. */
export type GateStateFor = (sid: string) => GateState;

/** Step carried by an approval payload (string or `{ step }`). */
function approvalStep(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload !== null && typeof payload === "object") {
    const step = (payload as { step?: unknown }).step;
    if (typeof step === "string") return step;
  }
  return "";
}

interface SessionApprovalState {
  stepApproved: boolean;
  approvedThisTurn: boolean;
  approvedOnce: boolean;
}

function newSessionApprovalState(): SessionApprovalState {
  return { stepApproved: false, approvedThisTurn: false, approvedOnce: false };
}

export interface QuestionApproval {
  readonly approvalKeys: Set<string>;
  readonly approvedKeys: Set<string>;
  readonly approvalListeners: Set<ApprovalListener>;
  /** Default state (the given state, or an unused off state when a `gateFor` is given). */
  readonly gateState: GateState;
  readonly approvalEpoch: number;
  /** Aggregate over sessions (kept for compatibility with the single-session API). */
  readonly approvedOnce: boolean;
  /** Aggregate over sessions. */
  readonly stepApprovedThisTurn: boolean;
  /** Aggregate over sessions. */
  readonly approvedThisTurn: boolean;
  readonly isOff: (sid: string) => boolean;
  /** no-op off; dedupe exact key; does NOT set `budget`. */
  approveOnce(key: string, sid?: string): boolean;
  /** `approveImplementationCheckpoint(sid, payload)`. */
  approveImplementationCheckpoint(sid: string, payload?: unknown): boolean;
  /** `onApproval(callback)` returns unsubscribe (Phase 6 builder wired). */
  onApproval(callback: ApprovalListener): () => void;
  /** `approved` returns `false` when off / not approved. */
  approved(sid: string): boolean;
  /** One session's turn flag (false when off or never approved). */
  stepApproved(sid: string): boolean;
  /** Consume one session's turn flag after a successful flush. */
  consumeStep(sid: string): void;
  /** Reset turn flags for one session, or every session without `sid`. */
  newTurn(sid?: string): void;
  /** Drop one session's flags and dedupe keys. */
  clearSession(sid: string): void;
  /** cleanup: clear listeners + approved keys + approval keys. */
  clear(): void;
}

/** Create a memory-only approval controller. `isOff` no-op off; `gateFor` defaults off. */
export function createQuestionApproval(
  isOff: (sid: string) => boolean,
  gateStateOrFor: GateState | GateStateFor = createGateState(false),
): QuestionApproval {
  const approvalKeys = new Set<string>(); // dedupe keys (`form:${id}` / `question:${id}`)
  const approvalListeners = new Set<ApprovalListener>();
  const sessions = new Map<string, SessionApprovalState>();
  const sessionKeys = new Map<string, Set<string>>();

  const defaultGate = typeof gateStateOrFor === "function" ? createGateState(false) : gateStateOrFor;
  const gateFor: GateStateFor =
    typeof gateStateOrFor === "function"
      ? (sid) => {
          try {
            return gateStateOrFor(sid);
          } catch {
            return defaultGate;
          }
        }
      : () => defaultGate;

  /** Throwing `isOff` is treated as off: approval never breaks the session. */
  const off = (sid: string): boolean => {
    try {
      return isOff(sid) === true;
    } catch {
      return true;
    }
  };

  const sessionFor = (sid: string): SessionApprovalState => {
    let entry = sessions.get(sid);
    if (!entry) {
      entry = newSessionApprovalState();
      sessions.set(sid, entry);
    }
    return entry;
  };

  const anySession = (pick: (entry: SessionApprovalState) => boolean): boolean => {
    for (const entry of sessions.values()) if (pick(entry)) return true;
    return false;
  };

  const state = { approvalEpoch: 0 };

  return {
    approvalKeys,
    approvedKeys: approvalKeys, // approved keys alias
    approvalListeners,
    gateState: defaultGate,
    get approvalEpoch() {
      return state.approvalEpoch;
    },
    get approvedOnce() {
      return anySession((entry) => entry.approvedOnce);
    },
    get stepApprovedThisTurn() {
      return anySession((entry) => entry.stepApproved);
    },
    get approvedThisTurn() {
      return anySession((entry) => entry.approvedThisTurn);
    },
    isOff,

    approveOnce(key: string, sid?: string): boolean {
      if (sid !== undefined && off(sid)) return false; // no-op off
      const fresh = approveOnce(approvalKeys, key);
      if (fresh && sid !== undefined) {
        let keys = sessionKeys.get(sid);
        if (!keys) {
          keys = new Set();
          sessionKeys.set(sid, keys);
        }
        keys.add(key);
      }
      return fresh;
    },

    approveImplementationCheckpoint(sid: string, payload?: unknown): boolean {
      if (off(sid)) return false; // no-op off
      const step = approvalStep(payload);
      const entry = sessionFor(sid);
      entry.stepApproved = true;
      entry.approvedThisTurn = true;
      entry.approvedOnce = true;
      state.approvalEpoch += 1; // approvalEpoch++
      const listeners = [...approvalListeners];
      if (listeners.length === 0) {
        try {
          approveStep(gateFor(sid)); // fallback: this session's budget = MUTATION_BUDGET (10)
        } catch {
          // a broken gate state never breaks approval
        }
      } else {
        // Phase 6: the builder runs; the parent keeps the gate armed with budget 0.
        for (const listener of listeners) {
          try {
            listener(sid, step); // notified once
          } catch {
            // listener errors never break approval
          }
        }
      }
      return true;
    },

    onApproval(callback: ApprovalListener): () => void {
      approvalListeners.add(callback);
      return () => {
        approvalListeners.delete(callback);
      };
    },

    approved(sid: string): boolean {
      if (off(sid)) return false; // no-op off; `approved` returns false
      return sessions.get(sid)?.approvedOnce === true;
    },

    stepApproved(sid: string): boolean {
      if (off(sid)) return false;
      return sessions.get(sid)?.stepApproved === true;
    },

    consumeStep(sid: string): void {
      const entry = sessions.get(sid);
      if (!entry) return;
      entry.stepApproved = false;
      entry.approvedThisTurn = false;
    },

    newTurn(sid?: string): void {
      if (typeof sid === "string") {
        const entry = sessions.get(sid);
        if (!entry) return;
        entry.stepApproved = false;
        entry.approvedThisTurn = false;
        return;
      }
      for (const entry of sessions.values()) {
        entry.stepApproved = false;
        entry.approvedThisTurn = false;
      }
    },

    clearSession(sid: string): void {
      sessions.delete(sid);
      const keys = sessionKeys.get(sid);
      if (keys) {
        for (const key of keys) approvalKeys.delete(key);
        sessionKeys.delete(sid);
      }
    },

    clear(): void {
      approvalListeners.clear();
      approvalKeys.clear(); // clear listeners + approved keys
      sessions.clear();
      sessionKeys.clear();
      state.approvalEpoch = 0;
    },
  };
}

// ---------------------------------------------------------------------------
// Event-shape guards (verified `@opencode` types; no runtime invented)
// ---------------------------------------------------------------------------

function formCreatedData(event: unknown): Record<string, unknown> | null {
  if (event === null || typeof event !== "object") return null;
  const e = event as { type?: unknown; data?: unknown };
  if (e.type !== "form.created") return null;
  return e.data !== null && typeof e.data === "object" && !Array.isArray(e.data)
    ? (e.data as Record<string, unknown>)
    : null;
}

/** `form.created` `data.form` record, or null for any other event. */
function formCreatedForm(event: unknown): Record<string, unknown> | null {
  const data = formCreatedData(event);
  const form = data?.form;
  return form !== null && typeof form === "object" && !Array.isArray(form)
    ? (form as Record<string, unknown>)
    : null;
}

/** `data.form.metadata`, `data.metadata` or event `metadata`; `{}` when absent. */
function formCreatedMetadata(event: unknown): Record<string, unknown> {
  const e = event as { metadata?: unknown } | null;
  const data = formCreatedData(event);
  const form = formCreatedForm(event);
  for (const candidate of [form?.metadata, data?.metadata, e?.metadata]) {
    if (candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)) {
      return candidate as Record<string, unknown>;
    }
  }
  return {};
}

/** `form.created` whose `metadata.kind` is exactly `"question"`. */
export function isQuestionFormCreated(event: unknown): boolean {
  if (formCreatedForm(event) === null) return false;
  return formCreatedMetadata(event).kind === "question";
}

/** `data.form.id` of a question form; undefined for any other event. */
export function questionFormId(event: unknown): string | undefined {
  if (!isQuestionFormCreated(event)) return undefined;
  const id = formCreatedForm(event)?.id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/** `data.form.metadata.tool.id` of a question form; undefined when absent. */
export function questionFormToolId(event: unknown): string | undefined {
  if (!isQuestionFormCreated(event)) return undefined;
  const tool = formCreatedMetadata(event).tool;
  if (tool === null || typeof tool !== "object" || Array.isArray(tool)) return undefined;
  const id = (tool as { id?: unknown }).id;
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * `form.replied` `Form.Answer`; exact `Implement this step`. When
 * `allowedFormIds` is provided (even empty), the replied `data.id` must be in
 * it; without a set the legacy answer-only check is kept for compatibility.
 */
export function formRepliedIsApproval(
  event: unknown,
  allowedFormIds?: ReadonlySet<string>,
): boolean {
  if (event === null || typeof event !== "object") return false;
  const e = event as { type?: unknown; data?: unknown };
  if (e.type !== "form.replied") return false; // not `form.created`, not `form.cancelled`
  const data = e.data;
  if (data === null || typeof data !== "object") return false;
  const d = data as { id?: unknown; answer?: unknown };
  if (allowedFormIds !== undefined) {
    if (typeof d.id !== "string" || !allowedFormIds.has(d.id)) return false;
  }
  return isQuestionApproval(d.answer); // `answer` real; not pending; not cancelled
}

/** `execute.after` native `question`, completed, real `Tool.Result`, exact proof. */
export function executeAfterIsApproval(event: unknown): boolean {
  if (event === null || typeof event !== "object") return false;
  const e = event as { tool?: unknown; status?: unknown; result?: unknown };
  if (e.tool !== QUESTION_TOOL_NAME) return false;
  if (e.status !== "completed") return false; // `status:"error"` no; no invented error
  if (e.result === undefined || e.result === null) return false; // real `event.result`
  return isQuestionApprovalResult(e.result); // completed-alone no; `event.input` no
}

/** `form.cancelled` → `approve=false`; does NOT revoke; cannot approve. */
export function formCancelledIsApproval(_event: unknown): false {
  return false;
}

/** Re-export verified budget constant (not applied by `approveOnce`). */
export const APPROVAL_MUTATION_BUDGET = MUTATION_BUDGET;
