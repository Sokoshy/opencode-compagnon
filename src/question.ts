/**
 * compagnon — Phase 2 question + exact implementation-checkpoint approval.
 *
 * Native `question` tool ONLY (`QUESTION_TOOL_NAME`); never register
 * native `question`, never wrap `ctx.tool.transform`, never nest `question`
 * in `execute`, never `ctx.session.command("question")`, no permission call.
 *
 * Approval contract (exact, no inference):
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
 *   form ID, no invented event fields. no
 *   `answer`, no `answers`, no `value`, no `selected`, no `choice`, no nothing invented. Search ONLY `result.output` (string
 *   exact), `result.content` (string exact / `{type:"text",text}` exact),
 *   `result.metadata` (exact `"Implement this step"`), and `result` itself if
 *   string. If native `question` shape cannot prove, no approval; rely on
 *   `form.replied`. `status==="error"` no. no error event.
 * - `form.replied` + `execute.after` dedupe: `approvalKeys`; `approveOnce`
 *   `form:${id}` / `question:${event.id}`; exact key only; no correlating
 *   invented IDs; `approvalEpoch`; `approvedOnce`.
 *
 * Approval action `approveImplementationCheckpoint(sid, payload)`:
 * - `isOff(sid)` → `false`.
 * - `payload` may be a step string or `{ step: string }`.
 * - With at least one approval listener (Phase 6 builder wired), notify it with
 *   `(sid, step)` and do NOT grant the parent `approveStep` budget (gate stays
 *   armed, budget 0); without a listener, fallback `approveStep(gateState)`.
 *   `gateState` is the caller's memory-only state (default `createGateState(false)`,
 *   shared with the Phase 4 permission gate). not permission; not ship; not setEnabled; not persisted.
 *   `MUTATION_BUDGET = 10`.
 * - `stepApprovedThisTurn = true`; `approvedThisTurn = true`;
 *   `approvalEpoch++`; `approvedKeys`; `approvalListeners` notified once.
 *   `onApproval(callback)` returns unsubscribe.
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

/**
 * `execute.after` `Tool.Result` proof. Search ONLY `result.output` (string
 * exact), `result.content` (string exact / `{type:"text",text}` exact),
 * `result.metadata` (exact `"Implement this step"`), `result` itself if
 * string. No invented `answer`/`answers`/`value`/`selected`/`choice`/
 * nothing invented. No approval on completed-alone.
 */
export function isQuestionApprovalResult(result: unknown): boolean {
  if (typeof result === "string") return result === IMPLEMENT_THIS_STEP;
  if (result === null || typeof result !== "object" || Array.isArray(result)) return false;
  const r = result as { output?: unknown; content?: unknown; metadata?: unknown };

  // output string exact
  if (r.output === IMPLEMENT_THIS_STEP) return true;

  // content string exact
  if (r.content === IMPLEMENT_THIS_STEP) return true;
  // content text exact (Tool.Content[] `{type:"text",text}`)
  if (Array.isArray(r.content) && r.content.some(contentPartIsImplement)) return true;

  // metadata contains exact `Implement this step`
  const md = r.metadata;
  if (md !== null && typeof md === "object" && !Array.isArray(md)) {
    for (const value of Object.values(md as Record<string, unknown>)) {
      if (value === IMPLEMENT_THIS_STEP) return true;
    }
  }

  return false;
}

// ---------------------------------------------------------------------------
// Approval keys + dedupe
// ---------------------------------------------------------------------------

/** `form:${id}`. */
export function formApprovalKey(id: string): string {
  return `form:${id}`;
}

/** `question:${event.id}`. */
export function questionApprovalKey(id: string): string {
  return `question:${id}`;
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

/** Step carried by an approval payload (string or `{ step }`). */
function approvalStep(payload: unknown): string {
  if (typeof payload === "string") return payload;
  if (payload !== null && typeof payload === "object") {
    const step = (payload as { step?: unknown }).step;
    if (typeof step === "string") return step;
  }
  return "";
}

export interface QuestionApproval {
  readonly approvalKeys: Set<string>;
  readonly approvedKeys: Set<string>;
  readonly approvalListeners: Set<ApprovalListener>;
  readonly gateState: GateState;
  readonly approvalEpoch: number;
  readonly approvedOnce: boolean;
  readonly stepApprovedThisTurn: boolean;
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
  /** reset turn flags. */
  newTurn(): void;
  /** cleanup: clear listeners + approved keys + approval keys. */
  clear(): void;
}

/** Create a memory-only approval controller. `isOff` no-op off; `gateState` defaults off. */
export function createQuestionApproval(
  isOff: (sid: string) => boolean,
  gateState: GateState = createGateState(false),
): QuestionApproval {
  const approvalKeys = new Set<string>(); // dedupe keys (`form:${id}` / `question:${id}`)
  const approvalListeners = new Set<ApprovalListener>();

  const state = {
    approvalKeys,
    approvedKeys: approvalKeys, // approved keys alias
    approvalListeners,
    gateState,
    approvalEpoch: 0,
    approvedOnce: false,
    stepApprovedThisTurn: false,
    approvedThisTurn: false,
    isOff,
  };

  return {
    approvalKeys,
    approvedKeys: approvalKeys, // approved keys alias
    approvalListeners,
    gateState,
    get approvalEpoch() {
      return state.approvalEpoch;
    },
    get approvedOnce() {
      return state.approvedOnce;
    },
    get stepApprovedThisTurn() {
      return state.stepApprovedThisTurn;
    },
    get approvedThisTurn() {
      return state.approvedThisTurn;
    },
    isOff,

    approveOnce(key: string, sid?: string): boolean {
      if (sid !== undefined && isOff(sid)) return false; // no-op off
      return approveOnce(approvalKeys, key);
    },

    approveImplementationCheckpoint(sid: string, payload?: unknown): boolean {
      if (isOff(sid)) return false; // no-op off
      const step = approvalStep(payload);
      state.stepApprovedThisTurn = true;
      state.approvedThisTurn = true;
      state.approvedOnce = true;
      state.approvalEpoch += 1; // approvalEpoch++
      const listeners = [...approvalListeners];
      if (listeners.length === 0) {
        approveStep(gateState); // fallback: budget = MUTATION_BUDGET (10)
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
      if (isOff(sid)) return false; // no-op off; `approved` returns false
      return state.approvedOnce;
    },

    newTurn(): void {
      state.stepApprovedThisTurn = false;
      state.approvedThisTurn = false;
    },

    clear(): void {
      approvalListeners.clear();
      approvalKeys.clear(); // clear listeners + approved keys
      state.approvalEpoch = 0;
      state.approvedOnce = false;
      state.stepApprovedThisTurn = false;
      state.approvedThisTurn = false;
    },
  };
}

// ---------------------------------------------------------------------------
// Event-shape guards (verified `@opencode` types; no runtime invented)
// ---------------------------------------------------------------------------

/** `form.replied` `Form.Answer`; exact `Implement this step`. */
export function formRepliedIsApproval(event: unknown): boolean {
  if (event === null || typeof event !== "object") return false;
  const e = event as { type?: unknown; data?: unknown };
  if (e.type !== "form.replied") return false; // not `form.created`, not `form.cancelled`
  const data = e.data;
  if (data === null || typeof data !== "object") return false;
  const d = data as { answer?: unknown };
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
