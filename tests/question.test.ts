import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MUTATION_BUDGET, approveStep, createGateState } from "../src/gate.ts";
import {
  CUSTOM_OPTION_LABEL,
  CONFIRM_AND_CONTINUE,
  DISCUSS,
  FALLBACK_TEXT,
  IMPLEMENT_THIS_STEP,
  MAX_HEADER_LENGTH,
  MAX_OPTIONS,
  MIN_OPTIONS,
  PRESENT_THIS_STEP,
  PRESENT_TO_IMPLEMENT,
  QUESTION_SKILL_GUIDELINES,
  QUESTION_SYSTEM,
  QUESTION_TOOL_NAME,
  approveOnce,
  createQuestionApproval,
  executeAfterIsApproval,
  formApprovalKey,
  formCancelledIsApproval,
  formRepliedIsApproval,
  isQuestionApproval,
  isQuestionApprovalResult,
  isQuestionFormCreated,
  questionApprovalKey,
  questionFormApprovalKey,
  questionFormId,
  questionFormToolId,
  questionTextFromInput,
} from "../src/question.ts";

// ---------------------------------------------------------------------------
// Exact labels
// ---------------------------------------------------------------------------

test("exact contract labels", () => {
  assert.equal(QUESTION_TOOL_NAME, "question");
  assert.equal(PRESENT_THIS_STEP, "Present this step");
  assert.equal(IMPLEMENT_THIS_STEP, "Implement this step");
  assert.equal(PRESENT_TO_IMPLEMENT, "Present this step → Implement this step");
  assert.equal(CONFIRM_AND_CONTINUE, "Confirm and continue");
  assert.equal(DISCUSS, "Discuss");
  assert.equal(CUSTOM_OPTION_LABEL, "Type something.");
  assert.equal(MAX_HEADER_LENGTH, 12);
  assert.equal(MIN_OPTIONS, 2);
  assert.equal(MAX_OPTIONS, 4);
  assert.equal(MUTATION_BUDGET, 10);
});

test("FALLBACK_TEXT exact French phrase + no fallback counts as response + no approval", () => {
  assert.match(
    FALLBACK_TEXT,
    /Pose la question en texte avec options numérotées, termine ton tour et attends la réponse explicite/,
  );
  assert.match(FALLBACK_TEXT, /aucun texte de fallback ne compte comme réponse/);
  assert.match(FALLBACK_TEXT, /cancel\/dismiss=pas approbation/);
  assert.match(FALLBACK_TEXT, /pending\/restart\/compact≠approbation/);
  // no fallback text counts as response
  assert.equal(isQuestionApproval({ k: FALLBACK_TEXT }), false);
  assert.equal(isQuestionApprovalResult(FALLBACK_TEXT), false);
  // cancel/dismiss = pas approbation; pending/restart/compact ≠ approbation
  assert.equal(isQuestionApproval({ k: "cancel" }), false);
  assert.equal(isQuestionApproval({ k: "dismiss" }), false);
  assert.equal(isQuestionApproval({ k: "pending" }), false);
  assert.equal(isQuestionApproval({ k: "restart" }), false);
  assert.equal(isQuestionApproval({ k: "compact" }), false);
});

// ---------------------------------------------------------------------------
// `isQuestionApproval` — `Form.Answer`, exact `Implement this step`, no array
// ---------------------------------------------------------------------------

test("isQuestionApproval: only Object.values(answer).some(v === 'Implement this step')", () => {
  assert.equal(isQuestionApproval({ k: IMPLEMENT_THIS_STEP }), true);
  assert.equal(isQuestionApproval({ k: "x", k2: IMPLEMENT_THIS_STEP }), true);

  // `Present this step` NOT approval (heading before `Implement this step`)
  assert.equal(isQuestionApproval({ k: PRESENT_THIS_STEP }), false);
  assert.equal(isQuestionApproval({ k: PRESENT_TO_IMPLEMENT }), false);
  assert.equal(isQuestionApproval({ k: "Present this step → Implement this step" }), false);
  assert.equal(isQuestionApproval({ k: "Implement" }), false);
  assert.equal(isQuestionApproval({ k: "implement this step" }), false); // not lowercase
  assert.equal(isQuestionApproval({ k: " Implement this step" }), false); // no trim
  assert.equal(isQuestionApproval({ k: "Implement this step " }), false); // no trim

  // `Confirm and continue` no; `Discuss` no; `Type something.` no; custom no
  assert.equal(isQuestionApproval({ k: CONFIRM_AND_CONTINUE }), false);
  assert.equal(isQuestionApproval({ k: DISCUSS }), false);
  assert.equal(isQuestionApproval({ k: CUSTOM_OPTION_LABEL }), false);
  assert.equal(isQuestionApproval({ k: "something custom" }), false);

  // `continue`, silence, empty
  assert.equal(isQuestionApproval({ k: "continue" }), false);
  assert.equal(isQuestionApproval({ k: "Continue" }), false);
  assert.equal(isQuestionApproval({}), false);
  assert.equal(isQuestionApproval({ k: "" }), false);

  // number / boolean / array no; no multiselect; `string[]` no
  assert.equal(isQuestionApproval({ k: 1 }), false);
  assert.equal(isQuestionApproval({ k: true }), false);
  assert.equal(isQuestionApproval({ k: false }), false);
  assert.equal(isQuestionApproval({ k: [IMPLEMENT_THIS_STEP] }), false);
  assert.equal(isQuestionApproval({ k: [IMPLEMENT_THIS_STEP, "x"] }), false);
  assert.equal(isQuestionApproval([IMPLEMENT_THIS_STEP]), false);

  // not an answer record; `Form.State` pending no; cancelled no
  assert.equal(isQuestionApproval(null), false);
  assert.equal(isQuestionApproval(undefined), false);
  assert.equal(isQuestionApproval(IMPLEMENT_THIS_STEP), false); // not bare string answer
  assert.equal(isQuestionApproval({ status: "pending" }), false);
  assert.equal(isQuestionApproval({ status: "cancelled" }), false);
  assert.equal(isQuestionApproval({ status: "answered", answer: { k: IMPLEMENT_THIS_STEP } }), false);
});

// ---------------------------------------------------------------------------
// `form.replied` / `form.cancelled` / `form.created`
// ---------------------------------------------------------------------------

test("form.replied `answer` exact; `form.cancelled` no; `form.created` no", () => {
  // `form.replied` `Form.Answer` `Record<string,string|number|boolean|string[]>`
  assert.equal(
    formRepliedIsApproval({ type: "form.replied", data: { id: "f1", sessionID: "s", answer: { k: IMPLEMENT_THIS_STEP } } }),
    true,
  );
  assert.equal(
    formRepliedIsApproval({ type: "form.replied", data: { id: "f1", sessionID: "s", answer: {} } }),
    false,
  );
  assert.equal(
    formRepliedIsApproval({ type: "form.replied", data: { id: "f1", sessionID: "s", answer: { k: CONFIRM_AND_CONTINUE } } }),
    false,
  );
  assert.equal(
    formRepliedIsApproval({ type: "form.replied", data: { id: "f1", sessionID: "s", answer: { k: PRESENT_THIS_STEP } } }),
    false,
  );

  // `form.cancelled` no approval; `approve=false`; does NOT revoke; cannot approve
  const cancelled = { type: "form.cancelled", data: { id: "f1", sessionID: "s" } };
  assert.equal(formCancelledIsApproval(cancelled), false);
  assert.equal(formRepliedIsApproval(cancelled), false);

  // `form.created` not approval; pending `Form.State` no
  assert.equal(formRepliedIsApproval({ type: "form.created", data: { form: {} } }), false);
  assert.equal(isQuestionApproval({ status: "pending" }), false);

  // no `QuestionRejectedError`; `status:"error"` no; `status:"cancelled"` no
  assert.equal(isQuestionApproval({ status: "error" }), false);
  assert.equal(isQuestionApprovalResult({ status: "error", output: IMPLEMENT_THIS_STEP }), true); // output exact independent
});

test("form.created identifies the question form; form.replied can require its id", () => {
  const created = {
    type: "form.created",
    data: {
      form: {
        id: "f1",
        sessionID: "s",
        title: "Implementation checkpoint",
        metadata: { kind: "question", tool: { id: "call1" } },
      },
    },
  };
  assert.equal(isQuestionFormCreated(created), true);
  assert.equal(questionFormId(created), "f1");
  assert.equal(questionFormToolId(created), "call1");

  const otherKind = { type: "form.created", data: { form: { id: "f2", metadata: { kind: "permission" } } } };
  assert.equal(isQuestionFormCreated(otherKind), false);
  assert.equal(questionFormId(otherKind), undefined);
  assert.equal(questionFormToolId(otherKind), undefined);

  // event-level metadata is also read (verified FormCreated.metadata)
  const eventMetadata = {
    type: "form.created",
    metadata: { kind: "question", tool: { id: "call9" } },
    data: { form: { id: "f9" } },
  };
  assert.equal(isQuestionFormCreated(eventMetadata), true);
  assert.equal(questionFormToolId(eventMetadata), "call9");

  const allowed = new Set(["f1"]);
  assert.equal(
    formRepliedIsApproval(
      { type: "form.replied", data: { id: "f1", answer: { foo: IMPLEMENT_THIS_STEP } } },
      allowed,
    ),
    true,
  );
  // an answer without a matching `form.created` is not an approval when the set is provided
  assert.equal(
    formRepliedIsApproval(
      { type: "form.replied", data: { id: "other", answer: { foo: IMPLEMENT_THIS_STEP } } },
      allowed,
    ),
    false,
  );
  assert.equal(
    formRepliedIsApproval(
      { type: "form.replied", data: { id: "other", answer: { foo: IMPLEMENT_THIS_STEP } } },
      new Set(),
    ),
    false,
  );
  // compatibility: no set keeps the legacy answer-only check
  assert.equal(
    formRepliedIsApproval({ type: "form.replied", data: { id: "other", answer: { foo: IMPLEMENT_THIS_STEP } } }),
    true,
  );

  // both channels share the tool-id key when `form.created` carries it
  assert.equal(questionFormApprovalKey(created), "question:call1");
  assert.equal(questionFormApprovalKey(created), questionApprovalKey("call1"));
  assert.equal(questionFormApprovalKey(otherKind), null);
  const keys = new Set<string>();
  assert.equal(approveOnce(keys, questionFormApprovalKey(created)!), true);
  assert.equal(approveOnce(keys, questionApprovalKey("call1")), false);
  assert.equal(formApprovalKey("f1"), "form:f1"); // legacy key stays available
});

test("questionTextFromInput: native questions[0].question first, legacy question fallback", () => {
  assert.equal(questionTextFromInput({ questions: [{ question: "native" }] }), "native");
  assert.equal(questionTextFromInput({ questions: [{ question: "native" }], question: "legacy" }), "native");
  assert.equal(questionTextFromInput({ question: "legacy" }), "legacy");
  assert.equal(questionTextFromInput({ questions: [{ question: "" }], question: "legacy" }), "legacy");
  assert.equal(questionTextFromInput({ questions: [] }), undefined);
  assert.equal(questionTextFromInput({ questions: [{ header: "x" }] }), undefined);
  assert.equal(questionTextFromInput(null), undefined);
  assert.equal(questionTextFromInput("question"), undefined);
});

// ---------------------------------------------------------------------------
// `execute.after` — `event.tool==="question"` + `status==="completed"` + result
// ---------------------------------------------------------------------------

test("execute.after: native `question`, completed, real `Tool.Result`, exact proof; completed-alone no", () => {
  const base = { tool: QUESTION_TOOL_NAME, status: "completed", id: "call1", sessionID: "s", input: {} };

  // `status:"error"` no; `QuestionRejectedError` no
  assert.equal(executeAfterIsApproval({ ...base, status: "error", error: { message: "x" } }), false);
  assert.equal(executeAfterIsApproval({ ...base, status: "error", error: { name: "QuestionRejectedError" } }), false);

  // completed-alone no; no real `event.result`; no `event.input`; no `event.id`-as-form; no `event.effect`/`event.message`
  assert.equal(executeAfterIsApproval({ ...base }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: {} }), false); // empty `Tool.Result`
  assert.equal(executeAfterIsApproval({ ...base, result: null }), false);
  assert.equal(executeAfterIsApproval({ ...base, input: { k: IMPLEMENT_THIS_STEP }, result: {} }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: {}, effect: IMPLEMENT_THIS_STEP }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: {}, message: IMPLEMENT_THIS_STEP }), false);
  assert.equal(executeAfterIsApproval({ ...base, id: IMPLEMENT_THIS_STEP, result: {} }), false);

  // not native `question`
  assert.equal(executeAfterIsApproval({ ...base, tool: "compagnon_question", result: { output: IMPLEMENT_THIS_STEP } }), false);
  assert.equal(executeAfterIsApproval({ ...base, tool: "other", result: { output: IMPLEMENT_THIS_STEP } }), false);

  // verified `Tool.Result` proof: output string exact
  assert.equal(executeAfterIsApproval({ ...base, result: { output: IMPLEMENT_THIS_STEP } }), true);
  // result itself if string
  assert.equal(executeAfterIsApproval({ ...base, result: IMPLEMENT_THIS_STEP }), true);
  // content text exact
  assert.equal(executeAfterIsApproval({ ...base, result: { content: IMPLEMENT_THIS_STEP } }), true);
  assert.equal(executeAfterIsApproval({ ...base, result: { content: [{ type: "text", text: IMPLEMENT_THIS_STEP }] } }), true);
  // metadata contains exact `Implement this step`; no `metadata.grantedImplement`
  assert.equal(executeAfterIsApproval({ ...base, result: { metadata: { k: IMPLEMENT_THIS_STEP } } }), true);
  assert.equal(executeAfterIsApproval({ ...base, result: { metadata: { grantedImplement: true } } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { metadata: { grantedImplement: IMPLEMENT_THIS_STEP } } }), true);
  // `Tool.Result` no `details`, no invented `answer`/`answers`/`value`/`selected`/`choice`
  assert.equal(executeAfterIsApproval({ ...base, result: { details: IMPLEMENT_THIS_STEP } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { answer: IMPLEMENT_THIS_STEP } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { answers: IMPLEMENT_THIS_STEP } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { value: IMPLEMENT_THIS_STEP } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { selected: IMPLEMENT_THIS_STEP } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { choice: IMPLEMENT_THIS_STEP } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { grantedImplement: true } }), false);
});

test("isQuestionApprovalResult searches ONLY output/content/metadata/string", () => {
  assert.equal(isQuestionApprovalResult(IMPLEMENT_THIS_STEP), true);
  assert.equal(isQuestionApprovalResult({ output: IMPLEMENT_THIS_STEP }), true);
  assert.equal(isQuestionApprovalResult({ content: IMPLEMENT_THIS_STEP }), true);
  assert.equal(isQuestionApprovalResult({ content: [{ type: "text", text: IMPLEMENT_THIS_STEP }] }), true);
  assert.equal(isQuestionApprovalResult({ metadata: { k: IMPLEMENT_THIS_STEP } }), true);
  assert.equal(isQuestionApprovalResult({}), false);
  assert.equal(isQuestionApprovalResult({ output: CONFIRM_AND_CONTINUE }), false);
  assert.equal(isQuestionApprovalResult({ output: { k: IMPLEMENT_THIS_STEP } }), false); // output string exact
  assert.equal(isQuestionApprovalResult(null), false);
  assert.equal(isQuestionApprovalResult(IMPLEMENT_THIS_STEP.length), false);
});

test("execute.after: native answers (`string[][]`) flattened; exact value only, no substring", () => {
  const base = { tool: QUESTION_TOOL_NAME, status: "completed", id: "call1", sessionID: "s", input: {} };

  // real native shape `{ output: { answers: [["Implement this step"]] } }`
  assert.equal(executeAfterIsApproval({ ...base, result: { output: { answers: [[IMPLEMENT_THIS_STEP]] } } }), true);
  assert.equal(executeAfterIsApproval({ ...base, result: { output: { answers: [IMPLEMENT_THIS_STEP] } } }), true);
  assert.equal(
    executeAfterIsApproval({ ...base, result: { metadata: { answers: [[IMPLEMENT_THIS_STEP]] } } }),
    true,
  );

  // strict: no trim, no substring, no bare non-array answers
  assert.equal(executeAfterIsApproval({ ...base, result: { output: { answers: [[" Implement this step"]] } } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { output: { answers: [["Implement this step "]] } } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { output: { answers: "Implement this step" } } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { output: { answers: [{ text: IMPLEMENT_THIS_STEP }] } } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { content: `Answer: ${IMPLEMENT_THIS_STEP}` } }), false);
  assert.equal(executeAfterIsApproval({ ...base, result: { content: ` ${IMPLEMENT_THIS_STEP} ` } }), false);
});

// ---------------------------------------------------------------------------
// `approveOnce` dedupe; `form:` / `question:`; no `MUTATION_BUDGET`; no-op off
// ---------------------------------------------------------------------------

test("approveOnce dedupe exact key; no MUTATION_BUDGET; no-op off", () => {
  assert.equal(formApprovalKey("f1"), "form:f1");
  assert.equal(questionApprovalKey("call1"), "question:call1");

  const keys = new Set<string>();
  assert.equal(approveOnce(keys, "form:f1"), true);
  assert.equal(approveOnce(keys, "form:f1"), false);
  assert.equal(approveOnce(keys, "question:call1"), true); // distinct key; don't correlate invented IDs
  assert.equal(approveOnce(keys, "form:call1"), true); // `form:` vs `question:` distinct

  // `approveOnce` does NOT set `budget = MUTATION_BUDGET`
  const gate = createGateState(true);
  assert.equal(gate.budget, 0);
  approveOnce(new Set(), "form:x");
  assert.equal(gate.budget, 0);
  approveStep(gate); // only `approveStep` pure gate.ts sets budget
  assert.equal(gate.budget, MUTATION_BUDGET);
});

// ---------------------------------------------------------------------------
// `approveImplementationCheckpoint(sid, payload)`
// ---------------------------------------------------------------------------

test("approveImplementationCheckpoint: listener gets step and no budget; no listener falls back to approveStep; no-op off", () => {
  const off = new Set<string>();
  const approval = createQuestionApproval((sid) => off.has(sid));

  let calls = 0;
  let seen: string | undefined;
  let seenStep: string | undefined;
  const unsubscribe = approval.onApproval((sid, step) => {
    calls += 1;
    seen = sid;
    seenStep = step;
  });

  assert.equal(approval.approvalEpoch, 0);
  assert.equal(approval.approvedOnce, false);
  assert.equal(approval.gateState.budget, 0);
  assert.equal(approval.stepApprovedThisTurn, false);
  assert.equal(approval.approvedThisTurn, false);

  // a listener means the builder runs: the parent gate stays at budget 0
  assert.equal(approval.approveImplementationCheckpoint("s1", { step: "do it" }), true);
  assert.equal(approval.gateState.budget, 0); // no `approveStep` when a builder listener exists
  assert.equal(approval.stepApprovedThisTurn, true);
  assert.equal(approval.approvedThisTurn, true);
  assert.equal(approval.approvedOnce, true);
  assert.equal(approval.approvalEpoch, 1); // approvalEpoch++
  assert.equal(calls, 1); // `approvalListeners` notified once
  assert.equal(seen, "s1");
  assert.equal(seenStep, "do it");
  assert.equal(approval.approved("s1"), true);

  // unsubscribe then a string payload: no listener → fallback budget
  unsubscribe();
  approval.approveImplementationCheckpoint("s1", "fallback step");
  assert.equal(calls, 1);
  assert.equal(seenStep, "do it");
  assert.equal(approval.gateState.budget, MUTATION_BUDGET); // fallback `approveStep` → 10

  // `approveOnce` + `approveImplementationCheckpoint` dedupe `form.replied` + `execute.after`
  const a = createQuestionApproval(() => false);
  assert.equal(a.approveOnce(formApprovalKey("f1"), "s"), true);
  assert.equal(a.approveImplementationCheckpoint("s", {}), true);
  assert.equal(a.gateState.budget, MUTATION_BUDGET); // no listener on `a`
  assert.equal(a.approveOnce(questionApprovalKey("call1"), "s"), true); // `execute.after` separate exact key
  assert.equal(a.approveOnce(formApprovalKey("f1"), "s"), false);
  assert.equal(a.approveOnce(questionApprovalKey("call1"), "s"), false);

  // no-op off
  off.add("off-session");
  const before = approval.approvalEpoch;
  assert.equal(approval.approveOnce("form:x", "off-session"), false); // no-op off
  assert.equal(approval.approveImplementationCheckpoint("off-session", {}), false); // no-op off
  assert.equal(approval.approvalEpoch, before);
  assert.equal(approval.approved("off-session"), false); // `approved` returns false off

  // form.cancelled cannot approve; `approved` returns false when not approved
  assert.equal(formCancelledIsApproval({ type: "form.cancelled", data: { id: "f", sessionID: "s" } }), false);
  assert.equal(createQuestionApproval(() => false).approved("s"), false);

  // cleanup: clear listeners + approved keys + approval keys
  approval.clear();
  assert.equal(approval.approvalListeners.size, 0);
  assert.equal(approval.approvedKeys.size, 0);
  assert.equal(approval.approvalKeys.size, 0);
  assert.equal(approval.approvedOnce, false);
});

test("approveImplementationCheckpoint no-op off; approvalListeners no-op off", () => {
  const approval = createQuestionApproval((sid) => sid === "off");
  let called = false;
  approval.onApproval(() => {
    called = true;
  });
  assert.equal(approval.approveImplementationCheckpoint("off", {}), false);
  assert.equal(called, false);
  assert.equal(approval.approvalListeners.size, 1); // registration kept; notified no-op off
  assert.equal(approval.approved("off"), false);
});

test("per-session flags: A does not credit B; consumeStep/clearSession are scoped", () => {
  const gates = new Map<string, ReturnType<typeof createGateState>>();
  const gateFor = (sid: string) => {
    let gate = gates.get(sid);
    if (!gate) {
      gate = createGateState(false);
      gates.set(sid, gate);
    }
    return gate;
  };
  const approval = createQuestionApproval(() => false, gateFor);

  assert.equal(approval.approveImplementationCheckpoint("A", "step A"), true);
  assert.equal(approval.stepApproved("A"), true);
  assert.equal(approval.stepApproved("B"), false);
  assert.equal(approval.approved("B"), false);
  assert.equal(gates.get("A")?.budget, MUTATION_BUDGET); // credited A's gate only
  assert.equal(gates.has("B"), false);
  assert.equal(approval.stepApprovedThisTurn, true); // aggregate stays compatible

  // B consuming its (empty) turn must not clear A.
  approval.consumeStep("B");
  assert.equal(approval.stepApproved("A"), true);

  approval.newTurn("B");
  assert.equal(approval.stepApproved("A"), true);
  approval.consumeStep("A");
  assert.equal(approval.stepApproved("A"), false);
  assert.equal(approval.approved("A"), true); // approvedOnce survives a consumed turn

  // Dedupe keys are scoped so clearSession can drop only this session's keys.
  assert.equal(approval.approveOnce(questionApprovalKey("call-a"), "A"), true);
  approval.clearSession("A");
  assert.equal(approval.approvalKeys.has(questionApprovalKey("call-a")), false);
  assert.equal(approval.approved("A"), false);

  // Legacy no-arg newTurn still resets every session.
  approval.approveImplementationCheckpoint("C", "step C");
  assert.equal(approval.stepApprovedThisTurn, true);
  approval.newTurn();
  assert.equal(approval.stepApprovedThisTurn, false);
});

// ---------------------------------------------------------------------------
// No invented API; `promptGuidelines` no; `QuestionRejectedError` no; no nested
// ---------------------------------------------------------------------------

test("no `compagnon_question`, no `QuestionRejectedError`, no `promptGuidelines`, no nested `execute`; Phase 4 permission hook is deny-only", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const srcDir = path.join(root, "src");
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith(".ts")) files.push(p);
    }
  };
  walk(srcDir);
  const stripComments = (s: string): string =>
    s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const questionSrc = stripComments(fs.readFileSync(path.join(srcDir, "question.ts"), "utf8"));
  const indexSrc = stripComments(fs.readFileSync(path.join(srcDir, "index.ts"), "utf8"));
  const all = stripComments(files.map((f) => fs.readFileSync(f, "utf8")).join("\n"))
    .replace(/compagnon_question/g, ""); // `compagnon_question` -> `question` in registered content; gate.ts untouched

  assert.equal(questionSrc.includes("compagnon_question"), false); // `compagnon_question` -> `question`
  assert.equal(indexSrc.includes("compagnon_question"), false); // no `compagnon_question` registration
  assert.equal(questionSrc.includes("QuestionRejectedError"), false); // not invented
  assert.equal(questionSrc.includes("promptGuidelines"), false); // NOT `promptGuidelines`
  assert.equal(questionSrc.includes("ctx.permission"), false); // no `ctx.permission` in question.ts
  assert.equal(indexSrc.includes("ctx.permission.hook(\"evaluate\""), true); // Phase 4 deny-only hook
  assert.equal(all.includes("permission question"), false);
  assert.equal(questionSrc.includes("ctx.session.synthetic"), false); // no synthetic Phase 2
  assert.equal(indexSrc.includes("ctx.session.synthetic("), true); // Phase 8 resume synthetic (allowed)
  // no `execute` nichant `question`
  assert.equal(/execute\s*\([^)]*["']question["']/.test(indexSrc), false);
  assert.equal(/tool\.call\(\s*["']question["']/.test(all), false);
  assert.equal(/session\.command\(\s*["']question["']/.test(all), false); // no `ctx.session.command question`
  assert.equal(questionSrc.includes("ctx.tool.transform"), false); // no wrapper `ctx.tool.transform`
  // `Tool.Result` no `details`; no invented approval fields
  for (const banned of ["grantedImplement", "event.effect", "event.message", "QuestionRejectedError"]) {
    assert.equal(questionSrc.includes(banned), false, `banned ${banned}`);
  }
  // not invented `exposure`, `executionMode`, `promptGuidelines`
  assert.equal(questionSrc.includes("exposure"), false);
  assert.equal(questionSrc.includes("executionMode"), false);
});

test("QUESTION_SYSTEM + QUESTION_SKILL_GUIDELINES: no `promptGuidelines`; native `question`; exact labels; FALLBACK_TEXT", () => {
  for (const text of [QUESTION_SYSTEM, QUESTION_SKILL_GUIDELINES]) {
    assert.equal(text.includes("promptGuidelines"), false);
    assert.equal(text.includes("compagnon_question"), false);
    assert.equal(text.includes("question"), true);
  }
  const g = QUESTION_SKILL_GUIDELINES;
  assert.equal(g.includes(PRESENT_TO_IMPLEMENT), true); // `Present this step → Implement this step`
  assert.equal(g.includes(PRESENT_THIS_STEP), true);
  assert.equal(g.includes(IMPLEMENT_THIS_STEP), true);
  assert.equal(g.includes(CONFIRM_AND_CONTINUE), true);
  assert.equal(g.includes(DISCUSS), true);
  assert.equal(g.includes(CUSTOM_OPTION_LABEL), true);
  assert.equal(g.includes(FALLBACK_TEXT), true);
  assert.match(g, /12/); // MAX_HEADER_LENGTH
  assert.match(g, /2–4|2-4/); // MIN_OPTIONS–MAX_OPTIONS
  assert.equal(g.includes("Confirm and continue"), true); // design no write budget
  assert.equal(QUESTION_SYSTEM.includes("promptGuidelines"), false);
});

// ---------------------------------------------------------------------------
// Registered `compagnon` / `compagnon-review` content: `compagnon_question` -> `question`
// ---------------------------------------------------------------------------

test("registered skill content: no `compagnon_question`; no pi-only `fffind`", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const skill = fs.readFileSync(path.join(root, "skills", "compagnon", "SKILL.md"), "utf8");
  const review = fs.readFileSync(path.join(root, "skills", "compagnon-review", "SKILL.md"), "utf8");
  const behavior = fs.readFileSync(path.join(root, "skills", "compagnon", "behavior.md"), "utf8");

  for (const content of [skill, review, behavior]) {
    assert.equal(content.includes("compagnon_question"), false);
  }
  // `compagnon_question` -> `question`
  assert.equal(/\bquestion\b/.test(skill), true);
  assert.equal(skill.includes("fffind"), false); // OpenCode uses glob/grep/read
  assert.equal(skill.includes(PRESENT_TO_IMPLEMENT) || skill.includes(IMPLEMENT_THIS_STEP), true);
  assert.equal(behavior.includes("Present this step → Implement this step"), true);
  assert.equal(behavior.includes(CONFIRM_AND_CONTINUE), true);
  assert.equal(behavior.includes(DISCUSS), true);
});
