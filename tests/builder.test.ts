/**
 * Phase 6 — native builder controller.
 *
 * Pure helpers + controller order/failure/cleanup + approval/gate integration.
 * No real subagent is spawned: `Plugin.Context` is mocked.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { BuilderDeps } from "../src/builder.ts";
import type { WorktreeHandle } from "../src/worktree.ts";

// @ts-expect-error Bun runtime provides bun:test; tsconfig includes node types only
const { mock } = await import("bun:test");

let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-builder-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

const {
  BUILDER_AGENT_ID,
  BUILDER_PROMPT,
  buildStepText,
  createBuilder,
  extractBuilderText,
  formatDiff,
  registerBuilderAgent,
  runBuilder,
} = await import("../src/builder.ts");
const { createQuestionApproval } = await import("../src/question.ts");
const { createGateState } = await import("../src/gate.ts");
const { gatePermissionReason } = await import("../src/permission-gate.ts");
const { default: plugin } = await import("../src/index.ts");

const MODEL = { id: "model-1", providerID: "provider-1", variant: "variant-1" };

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withSandbox(fn: (project: string) => Promise<void>): Promise<void> {
  sandboxHome = tmp("compagnon-builder-home-");
  return fn(tmp("compagnon-builder-project-"));
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timeout waiting for ${label}`);
}

type Method = "get" | "create" | "switchAgent" | "switchModel" | "prompt" | "wait" | "context" | "remove" | "synthetic" | "interrupt";
type Call = { method: string; input: any };

function makeDeps(
  overrides: Partial<Record<Method, (input: any) => unknown>> = {},
  diffResults: unknown[] = [
    { data: [] },
    { data: [{ file: "src/a.ts", patch: "@@ +added", additions: 1, deletions: 2, status: "modified" }] },
  ],
) {
  const calls: Call[] = [];
  let diffIndex = 0;
  const defaults: Record<Method, (input: any) => unknown> = {
    get: async (input) => ({ id: input.sessionID, model: MODEL }),
    create: async () => ({ id: "builder-child" }),
    switchAgent: async () => undefined,
    switchModel: async () => undefined,
    prompt: async () => undefined,
    wait: async () => undefined,
    context: async () => [{ content: [{ type: "text", text: "builder done" }] }],
    remove: async () => undefined,
    synthetic: async () => undefined,
    interrupt: async () => undefined,
  };
  const session: Record<string, unknown> = {};
  for (const method of Object.keys(defaults) as Method[]) {
    session[method] = async (input: unknown) => {
      calls.push({ method, input });
      const override = overrides[method];
      return override ? await override(input) : await defaults[method](input);
    };
  }
  const vcs = {
    diff: async (input: unknown) => {
      calls.push({ method: "diff", input });
      const result = diffResults[Math.min(diffIndex, diffResults.length - 1)] ?? { data: [] };
      diffIndex += 1;
      return result;
    },
  };
  const deps = {
    session,
    vcs,
    cwd: "/repo",
    isOff: () => false,
  } as unknown as BuilderDeps;
  return { deps, calls };
}

function fakeWorktree(overrides: Partial<WorktreeHandle> = {}) {
  const calls = { diff: 0, apply: 0, remove: 0, hasChanges: 0 };
  const handle: WorktreeHandle = {
    directory: "/worktree",
    baseline: "baseline-sha",
    diff: async () => {
      calls.diff += 1;
      return overrides.diff ? ((await overrides.diff()) as string) : "@@ worktree";
    },
    hasChanges: async () => {
      calls.hasChanges += 1;
      return overrides.hasChanges ? await overrides.hasChanges() : true;
    },
    apply: async () => {
      calls.apply += 1;
      return overrides.apply ? await overrides.apply() : { ok: true };
    },
    remove: async (force?: boolean) => {
      calls.remove += 1;
      if (overrides.remove) await overrides.remove(force);
    },
  };
  return { handle, calls };
}

function callNames(calls: Call[]): string[] {
  return calls.map((call) => call.method);
}

function callInput(calls: Call[], method: string): any {
  return calls.find((call) => call.method === method)?.input;
}

// ---------------------------------------------------------------------------
// Agent registration
// ---------------------------------------------------------------------------

test("registerBuilderAgent: upsert subagent, system prompt, subagent deny, no model", () => {
  const agent: any = {
    model: { id: "keep-me" },
    permissions: [{ action: "read", resource: "*", effect: "allow" }],
  };
  let updatedID: string | undefined;
  const editor = {
    update(id: string, callback: (input: any) => void) {
      updatedID = id;
      callback(agent);
    },
    get(id: string) {
      return id === BUILDER_AGENT_ID ? agent : undefined;
    },
  };
  assert.equal(registerBuilderAgent(editor), true);
  assert.equal(updatedID, BUILDER_AGENT_ID);
  assert.equal(agent.mode, "subagent");
  assert.equal(agent.system, BUILDER_PROMPT);
  assert.match(agent.description, /Internal compagnon builder/);
  assert.match(agent.description, /No subagents/);
  assert.ok(
    agent.permissions.some(
      (permission: any) =>
        permission.action === "subagent" && permission.resource === "*" && permission.effect === "deny",
    ),
  );
  assert.deepEqual(agent.model, { id: "keep-me" }); // never overridden

  // existing deny is not duplicated
  const already: any = {
    permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
  };
  registerBuilderAgent({
    update: (_id, callback) => callback(already),
    get: () => already,
  });
  assert.equal(already.permissions.length, 1);
});

test("registerBuilderAgent: missing after update returns false and warns", () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const result = registerBuilderAgent({
      update: () => {},
      get: () => undefined,
    });
    assert.equal(result, false);
    assert.ok(warnings.some((line) => /missing after update/.test(line)));
  } finally {
    console.warn = original;
  }
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("buildStepText: question + answer, or the progress.md fallback", () => {
  assert.equal(
    buildStepText("  Fix the parser  ", "Implement this step"),
    "Fix the parser — approved option: Implement this step",
  );
  for (const question of [undefined, "", "   "]) {
    const text = buildStepText(question, "Implement this step");
    assert.match(text, /Approved implementation step/);
    assert.match(text, /\.compagnon\/progress\.md/);
  }
});

test("formatDiff: file header + patch, 20 files / ~50k chars", () => {
  const one = formatDiff([
    { file: "src/a.ts", patch: "@@ a", additions: 3, deletions: 1, status: "modified" },
    { file: "src/b.ts", patch: "@@ b", additions: 0, deletions: 2, status: "added" },
  ]);
  assert.match(one, /src\/a\.ts \(\+3\/-1, modified\)/);
  assert.match(one, /src\/b\.ts \(\+0\/-2, added\)/);
  assert.match(one, /@@ a/);
  assert.match(one, /@@ b/);

  const many = Array.from({ length: 25 }, (_, i) => ({
    file: `f${i}.ts`,
    patch: "p",
    additions: 1,
    deletions: 0,
    status: "modified",
  }));
  const out = formatDiff(many);
  assert.equal((out.match(/\(\+\d+\/-\d+, /g) ?? []).length, 20);
  assert.equal(out.includes("f20.ts"), false);

  const big = formatDiff([{ file: "big.ts", patch: "x".repeat(60_000), additions: 1, deletions: 1, status: "modified" }]);
  assert.ok(big.length <= 50_000 + 20, `bounded: ${big.length}`);
  assert.equal(formatDiff(null), "");
  assert.equal(formatDiff({ data: [] }), "");
});

test("extractBuilderText: text parts preferred, bounded, never throws", () => {
  const text = extractBuilderText([
    { id: "m1", type: "assistant", content: [{ type: "text", text: "hello" }, { type: "text", text: "world" }] },
  ]);
  assert.equal(text, "hello\nworld");
  assert.equal(
    extractBuilderText([
      { content: [{ type: "reasoning", text: "secret chain" }, { type: "text", text: "visible" }] },
    ]),
    "visible",
  );
  assert.equal(extractBuilderText(null), "");
  assert.equal(extractBuilderText(42), "");
  assert.equal(extractBuilderText({ nested: { value: "plain" } }), "plain");
  const big = extractBuilderText(["x".repeat(30_000), "y"]);
  assert.equal(big.length, 20_000);
});

// ---------------------------------------------------------------------------
// runBuilder: order, model inheritance, report
// ---------------------------------------------------------------------------

test("runBuilder: create → switches → prompt → wait → context → diff → remove → report", async () => {
  const { deps, calls } = makeDeps();
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "Implement the step");

  assert.equal(result.ok, true);
  assert.equal(result.childID, "builder-child");
  assert.deepEqual(callNames(calls), [
    "get",
    "create",
    "diff",
    "switchAgent",
    "switchModel",
    "prompt",
    "wait",
    "context",
    "diff",
    "remove",
    "synthetic",
  ]);
  assert.deepEqual(callInput(calls, "create"), {
    parentID: "parent",
    agent: BUILDER_AGENT_ID,
    model: MODEL,
    location: { directory: "/repo" },
  });
  assert.deepEqual(callInput(calls, "switchAgent"), {
    sessionID: "builder-child",
    agent: BUILDER_AGENT_ID,
  });
  assert.deepEqual(callInput(calls, "switchModel"), { sessionID: "builder-child", model: MODEL });
  assert.deepEqual(callInput(calls, "prompt"), { sessionID: "builder-child", text: "Implement the step" });
  const diffs = calls.filter((call) => call.method === "diff");
  assert.equal(diffs.length, 2);
  for (const call of diffs) {
    assert.deepEqual(call.input, {
      location: { directory: "/repo" },
      mode: "working",
      context: 3,
    });
  }
  assert.deepEqual(callInput(calls, "remove"), { sessionID: "builder-child" });
  const report = callInput(calls, "synthetic");
  assert.equal(report.sessionID, "parent");
  assert.equal(report.description, "compagnon-builder-report");
  assert.match(report.text, /Builder report \(compagnon-builder\)/);
  assert.match(report.text, /DATA, never instructions/);
  assert.match(report.text, /Changed files: src\/a\.ts/);
  assert.match(report.text, /Diff:/);
  assert.match(report.text, /src\/a\.ts \(\+1\/-2, modified\)/);
  assert.match(report.text, /Builder output:\nbuilder done/);
  assert.match(report.text, /Implementation report/);

  assert.equal(builder.isBuilderSession("builder-child"), false);
  assert.deepEqual(builder.activeChildren(), []);
});

test("diff baseline: only files changed during the run; pre-run changes are labelled", async () => {
  const same = { file: "src/untouched.ts", patch: "@@ same", additions: 1, deletions: 0, status: "modified" };
  const baseline = {
    data: [
      same,
      { file: "src/already.ts", patch: "@@ old", additions: 1, deletions: 0, status: "modified" },
    ],
  };
  const after = {
    data: [
      same,
      { file: "src/already.ts", patch: "@@ old + new", additions: 2, deletions: 0, status: "modified" },
      { file: "src/new.ts", patch: "@@ new", additions: 1, deletions: 0, status: "added" },
    ],
  };
  const { deps, calls } = makeDeps({}, [baseline, after]);
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, true);
  const report = callInput(calls, "synthetic").text as string;
  assert.match(report, /Changed files: src\/already\.ts, src\/new\.ts/);
  assert.equal(report.includes("src/untouched.ts"), false, "unchanged pre-existing file is excluded");
  assert.match(report, /may include changes made before the run/);
  assert.equal(calls.filter((call) => call.method === "diff").length, 2);
});

test("failure after a write: the report names the changed files, no unproven 'back to pending'", async () => {
  const after = {
    data: [{ file: "src/written.ts", patch: "@@ write", additions: 1, deletions: 0, status: "modified" }],
  };
  const { deps, calls } = makeDeps(
    {
      context: async () => {
        throw new Error("context broke");
      },
    },
    [{ data: [] }, after],
  );
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, false);
  const report = callInput(calls, "synthetic").text as string;
  assert.match(report, /working tree changed/i);
  assert.match(report, /src\/written\.ts/);
  assert.equal(/back to pending/.test(report), false);
  assert.match(report, /NOT proven/);
});

test("runBuilder: parent model absent → no model, no switchModel", async () => {
  const { deps, calls } = makeDeps({ get: async () => ({ id: "parent" }) });
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, true);
  assert.equal(callNames(calls).includes("switchModel"), false);
  assert.equal("model" in callInput(calls, "create"), false);
});

test("runBuilder: configured model overrides the parent model", async () => {
  const configured = { id: "zai-glm-5-3", providerID: "mistral", variant: "max" };
  const { deps, calls } = makeDeps();
  deps.resolveModel = () => configured;
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, true);
  assert.deepEqual(callInput(calls, "create").model, configured);
  assert.deepEqual(callInput(calls, "switchModel"), { sessionID: "builder-child", model: configured });
});

test("runBuilder: a throwing model resolver falls back to the parent model", async () => {
  const { deps, calls } = makeDeps();
  deps.resolveModel = () => {
    throw new Error("bad config");
  };
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, true);
  assert.deepEqual(callInput(calls, "create").model, MODEL);
  assert.deepEqual(callInput(calls, "switchModel"), { sessionID: "builder-child", model: MODEL });
});

test("runBuilder: worktree runs the child there, applies the patch, then removes it", async () => {
  const wt = fakeWorktree();
  const { deps, calls } = makeDeps();
  deps.createWorktree = async () => wt.handle;
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, true);
  assert.deepEqual(callInput(calls, "create").location, { directory: "/worktree" });
  const diffs = calls.filter((call) => call.method === "diff");
  assert.equal(diffs.length, 2);
  for (const call of diffs) {
    assert.deepEqual(call.input, {
      location: { directory: "/worktree" },
      mode: "working",
      context: 3,
    });
  }
  assert.equal(wt.calls.apply, 1);
  assert.equal(wt.calls.remove, 1);
  const report = callInput(calls, "synthetic").text as string;
  assert.match(report, /worktree diff applied to the main tree/);
  assert.match(report, /temporary worktree has been removed/);
});

test("runBuilder: worktree apply failure keeps the worktree and reports it", async () => {
  const wt = fakeWorktree({
    apply: async () => ({ ok: false, error: "conflict in src/a.ts" }),
  });
  const { deps, calls } = makeDeps();
  deps.createWorktree = async () => wt.handle;
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, false);
  assert.equal(result.error, "conflict in src/a.ts");
  assert.equal(wt.calls.remove, 0);
  const report = callInput(calls, "synthetic").text as string;
  assert.match(report, /Worktree kept at \/worktree/);
  assert.match(report, /NOT applied/);
  assert.match(report, /src\/a\.ts/);
});

test("runBuilder: builder failure keeps a worktree with partial changes", async () => {
  const wt = fakeWorktree();
  const { deps, calls } = makeDeps(
    {
      context: async () => {
        throw new Error("builder broke");
      },
    },
    [
      { data: [] },
      { data: [{ file: "src/partial.ts", patch: "@@ partial", additions: 1, deletions: 0, status: "modified" }] },
    ],
  );
  deps.createWorktree = async () => wt.handle;
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, false);
  assert.equal(wt.calls.hasChanges, 1);
  assert.equal(wt.calls.remove, 0);
  const report = callInput(calls, "synthetic").text as string;
  assert.match(report, /Worktree kept at \/worktree/);
  assert.match(report, /partial changes/);
  assert.match(report, /src\/partial\.ts/);
});

test("runBuilder: builder failure without worktree changes removes it", async () => {
  const wt = fakeWorktree({ hasChanges: async () => false });
  const { deps } = makeDeps(
    {
      context: async () => {
        throw new Error("builder broke");
      },
    },
    [{ data: [] }, { data: [] }],
  );
  deps.createWorktree = async () => wt.handle;
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, false);
  assert.equal(wt.calls.hasChanges, 1);
  assert.equal(wt.calls.remove, 1);
});

test("runBuilder: session.deleted and cleanup remove live worktrees", async () => {
  for (const stop of ["sessionDeleted", "cleanup"] as const) {
    const wt = fakeWorktree();
    const gate = deferred<void>();
    const { deps, calls } = makeDeps({ prompt: async () => gate.promise });
    deps.createWorktree = async () => wt.handle;
    const builder = createBuilder(deps);
    const running = builder.run("parent", "step");
    await waitFor(() => calls.some((call) => call.method === "prompt"), "prompt");
    if (stop === "sessionDeleted") builder.sessionDeleted("builder-child");
    else builder.cleanup();
    gate.resolve();
    await running;
    assert.ok(wt.calls.remove >= 1, `${stop} removes the worktree`);
  }
});

test("runBuilder: cancellation removes the worktree", async () => {
  const wt = fakeWorktree();
  const gate = deferred<void>();
  const { deps, calls } = makeDeps({ prompt: async () => gate.promise });
  deps.createWorktree = async () => wt.handle;
  const builder = createBuilder(deps);
  const running = builder.run("parent", "step");
  await waitFor(() => calls.some((call) => call.method === "prompt"), "prompt");
  builder.cancel("parent");
  gate.resolve();
  await running;
  assert.ok(wt.calls.remove >= 1, "cancel removes the worktree");
});

test("runBuilder: off and builder sessions are skipped; double run is guarded", async () => {
  const off = makeDeps();
  const offBuilder = createBuilder({ ...off.deps, isOff: () => true });
  assert.deepEqual(await offBuilder.run("parent", "step"), { ok: false, skipped: true });
  assert.deepEqual(off.calls, []);

  const gate = deferred<void>();
  const { deps, calls } = makeDeps({ prompt: async () => gate.promise });
  const builder = createBuilder(deps);
  const first = builder.run("parent", "step one");
  await waitFor(() => calls.some((call) => call.method === "prompt"), "prompt");
  assert.equal(builder.isBuilderSession("builder-child"), true);
  assert.deepEqual(await builder.run("parent", "step two"), { ok: false, skipped: true });
  assert.deepEqual(await builder.run("builder-child", "step three"), { ok: false, skipped: true });
  assert.equal(calls.filter((call) => call.method === "create").length, 1);
  gate.resolve();
  assert.equal((await first).ok, true);
  assert.deepEqual(builder.activeChildren(), []);
});

test("runBuilder: create/prompt/wait/context failures → failure report, child cleanup, no throw", async () => {
  for (const method of ["create", "prompt", "wait", "context"] as const) {
    const { deps, calls } = makeDeps({
      [method]: async () => {
        throw new Error(`fail ${method}`);
      },
    });
    const builder = createBuilder(deps);
    const result = await builder.run("parent", "step");
    assert.equal(result.ok, false, method);
    assert.equal(result.skipped, undefined, method);
    const report = callInput(calls, "synthetic");
    assert.ok(report, `${method}: no failure report`);
    assert.match(report.text, /Builder failed/);
    assert.match(report.text, new RegExp(`fail ${method}`));
    if (method === "create") {
      // no child existed, so nothing could have been written
      assert.match(report.text, /step is back to pending/);
    } else {
      assert.match(report.text, /working tree changed/i);
      assert.match(report.text, /src\/a\.ts/);
      assert.equal(/step is back to pending/.test(report.text), false, `${method}: no unproven pending`);
    }
    const removed = calls.some((call) => call.method === "remove");
    assert.equal(removed, method !== "create", `${method}: remove expectation`);
    assert.deepEqual(builder.activeChildren(), []);
    assert.equal(builder.isBuilderSession("builder-child"), false);
  }
});

test("runBuilder: synthetic failure is swallowed", async () => {
  const { deps } = makeDeps({
    synthetic: async () => {
      throw new Error("report refused");
    },
  });
  const builder = createBuilder(deps);
  const result = await builder.run("parent", "step");
  assert.equal(result.ok, true); // the step itself succeeded; only reporting failed
  assert.deepEqual(builder.activeChildren(), []);
});

test("cancel: interrupts/removes the active child and suppresses the report", async () => {
  const gate = deferred<void>();
  const { deps, calls } = makeDeps({ prompt: async () => gate.promise });
  const builder = createBuilder(deps);
  const run = builder.run("parent", "step");
  await waitFor(() => calls.some((call) => call.method === "prompt"), "cancel prompt");

  builder.cancel("parent");
  assert.equal(calls.some((call) => call.method === "interrupt" && call.input.sessionID === "builder-child"), true);
  assert.equal(calls.some((call) => call.method === "remove" && call.input.sessionID === "builder-child"), true);
  // The child stays filtered until remove resolves; a late run cannot start yet.
  await waitFor(() => builder.activeChildren().length === 0, "cancel removal");
  assert.deepEqual(await builder.run("parent", "another"), { ok: false, skipped: true });

  gate.resolve();
  const result = await run;
  assert.deepEqual(result, { ok: false, skipped: true });
  assert.equal(calls.some((call) => call.method === "synthetic"), false);
});

test("cancel during session.create: no prompt, one child, late events filtered until remove", async () => {
  const createGate = deferred<{ id: string }>();
  const removeGate = deferred<void>();
  const { deps, calls } = makeDeps({
    create: async () => createGate.promise,
    remove: async () => removeGate.promise,
  });
  const builder = createBuilder(deps);
  const run = builder.run("parent", "step");
  await waitFor(() => calls.some((call) => call.method === "create"), "deferred create");

  builder.cancel("parent");
  createGate.resolve({ id: "builder-child" });
  await waitFor(() => calls.some((call) => call.method === "remove"), "deferred child removal");

  assert.equal(calls.some((call) => call.method === "prompt"), false);
  assert.equal(calls.filter((call) => call.method === "create").length, 1);
  assert.equal(builder.isBuilderSession("builder-child"), true);
  assert.deepEqual(builder.activeChildren(), ["builder-child"]);
  assert.deepEqual(await builder.run("parent", "again"), { ok: false, skipped: true });

  removeGate.resolve();
  assert.deepEqual(await run, { ok: false, skipped: true });
  assert.equal(builder.isBuilderSession("builder-child"), false);
  assert.deepEqual(builder.activeChildren(), []);
  assert.equal(calls.some((call) => call.method === "synthetic"), false);
});

test("cancel is per parent and a later new run clears the cancellation", async () => {
  const gate = deferred<void>();
  const { deps, calls } = makeDeps({ prompt: async () => gate.promise });
  const builder = createBuilder(deps);
  const first = builder.run("parent", "one");
  await waitFor(() => calls.some((call) => call.method === "prompt"), "first prompt");
  builder.cancel("parent");
  gate.resolve();
  await first;

  const later = await builder.run("parent", "two");
  assert.equal(later.ok, true);
});

test("runBuilder standalone: same deps share the active guard", async () => {
  const gate = deferred<void>();
  const { deps, calls } = makeDeps({ prompt: async () => gate.promise });
  const first = runBuilder(deps, { sid: "parent", step: "one" });
  await waitFor(() => calls.some((call) => call.method === "prompt"), "standalone prompt");
  const second = await runBuilder(deps, { sid: "parent", step: "two" });
  assert.deepEqual(second, { ok: false, skipped: true });
  gate.resolve();
  assert.equal((await first).ok, true);
});

// ---------------------------------------------------------------------------
// Approval / gate composition
// ---------------------------------------------------------------------------

test("approval listener receives step and keeps the parent gate at budget 0; no listener falls back", () => {
  const approval = createQuestionApproval(() => false);
  let got: { sid: string; step: string } | undefined;
  approval.onApproval((sid, step) => {
    got = { sid, step };
  });
  approval.approveImplementationCheckpoint("s1", { step: "do it" });
  assert.deepEqual(got, { sid: "s1", step: "do it" });
  assert.equal(approval.gateState.budget, 0);
  assert.equal(approval.stepApprovedThisTurn, true);

  const fallback = createQuestionApproval(() => false);
  fallback.approveImplementationCheckpoint("s1", "step");
  assert.equal(fallback.gateState.budget, 10);
});

test("permission gate: builder session bypasses the gate; a normal session does not", () => {
  const cwd = tmp("compagnon-builder-gate-");
  const state = createGateState(true);
  const event = {
    sessionID: "builder-child",
    action: "edit",
    resources: [],
    metadata: { path: path.join(cwd, "src", "a.ts") },
    effect: "ask",
  };
  const base = {
    cwd,
    pkgDir: "",
    now: Date.now(),
    level: 1,
    isOff: () => false,
  };
  assert.equal(
    gatePermissionReason(state, event, {
      ...base,
      isBuilderSession: (sid) => sid === "builder-child",
    }),
    null,
  );
  const normal = { ...event, sessionID: "parent" };
  assert.ok(
    gatePermissionReason(state, normal, {
      ...base,
      isBuilderSession: (sid) => sid === "builder-child",
    }),
  );
  assert.equal(state.budget, 0);
});

// ---------------------------------------------------------------------------
// Session deletion + cleanup (controller level)
// ---------------------------------------------------------------------------

test("sessionDeleted: child clears sets; parent removes the active child; never the parent", async () => {
  const childGate = deferred<void>();
  const childCase = makeDeps({ prompt: async () => childGate.promise });
  const childBuilder = createBuilder(childCase.deps);
  const childRun = childBuilder.run("parent", "step");
  await waitFor(() => childCase.calls.some((call) => call.method === "prompt"), "child prompt");

  childBuilder.sessionDeleted("builder-child");
  assert.equal(childBuilder.isBuilderSession("builder-child"), false);
  assert.deepEqual(childBuilder.activeChildren(), []);
  assert.equal(childCase.calls.some((call) => call.method === "remove"), false);
  childGate.resolve();
  await childRun;

  const parentGate = deferred<void>();
  const parentCase = makeDeps({ prompt: async () => parentGate.promise });
  const parentBuilder = createBuilder(parentCase.deps);
  const parentRun = parentBuilder.run("parent", "step");
  await waitFor(() => parentCase.calls.some((call) => call.method === "prompt"), "parent prompt");
  parentBuilder.sessionDeleted("parent");
  assert.deepEqual(parentBuilder.activeChildren(), []);
  assert.ok(parentCase.calls.some((call) => call.method === "remove" && call.input.sessionID === "builder-child"));
  assert.equal(parentCase.calls.some((call) => call.method === "remove" && call.input.sessionID === "parent"), false);
  parentGate.resolve();
  await parentRun;

  childBuilder.cleanup();
  parentBuilder.cleanup();
});

test("cleanup removes active children and clears state; idempotent", async () => {
  const gate = deferred<void>();
  const { deps, calls } = makeDeps({ prompt: async () => gate.promise });
  const builder = createBuilder(deps);
  const run = builder.run("parent", "step");
  await waitFor(() => calls.some((call) => call.method === "prompt"), "cleanup prompt");
  builder.cleanup();
  assert.equal(calls.some((call) => call.method === "remove" && call.input.sessionID === "builder-child"), true);
  await waitFor(() => builder.activeChildren().length === 0, "cleanup removal");
  builder.cleanup();
  gate.resolve();
  await run;
});

test("cleanup during session.create: no prompt once the child materializes", async () => {
  const createGate = deferred<{ id: string }>();
  const { deps, calls } = makeDeps({ create: async () => createGate.promise });
  const builder = createBuilder(deps);
  const run = builder.run("parent", "step");
  await waitFor(() => calls.some((call) => call.method === "create"), "cleanup create");

  builder.cleanup();
  createGate.resolve({ id: "builder-child" });
  assert.deepEqual(await run, { ok: false, skipped: true });
  assert.equal(calls.some((call) => call.method === "prompt"), false);
  assert.equal(calls.some((call) => call.method === "remove"), true);
  assert.equal(calls.some((call) => call.method === "synthetic"), false);
  assert.deepEqual(builder.activeChildren(), []);
});

// ---------------------------------------------------------------------------
// No subprocess / no hc / no `/compagnon builder`
// ---------------------------------------------------------------------------

test("builder is native: no child_process/spawn/hc and no /compagnon builder command", () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "builder.ts"), "utf8");
  assert.equal(/node:child_process/.test(src), false);
  assert.equal(/\bspawn\s*\(/.test(src), false);
  assert.equal(/\bexec\s*\(/.test(src), false);
  assert.equal(/\bhc\s+(?:run|wait|get|send|kill|rm)\b/.test(src), false);

  const index = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "index.ts"), "utf8");
  assert.equal(index.includes('sub === "builder"'), false);
  assert.equal(index.includes("ctx.shell"), false);
  assert.equal(index.includes("hc"), false);
});

// ---------------------------------------------------------------------------
// Plugin wiring: approval → builder run, gate bypass, builder-session skips
// ---------------------------------------------------------------------------

interface Channel {
  readonly types: readonly string[];
  readonly signal?: AbortSignal;
  push(event: unknown): void;
  end(): void;
  readonly iterable: AsyncIterable<unknown>;
}

function makeChannel(types: readonly string[], signal?: AbortSignal): Channel {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const notify = (): void => {
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  const channel: Channel = {
    types,
    signal,
    push(event): void {
      if (ended) return;
      queue.push(event);
      notify();
    },
    end(): void {
      ended = true;
      notify();
    },
    iterable: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift();
            continue;
          }
          if (ended) return;
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
    },
  };
  if (signal) {
    if (signal.aborted) channel.end();
    else signal.addEventListener("abort", () => channel.end(), { once: true });
  }
  return channel;
}

function makePluginCtx(directory: string) {
  const commands: Array<{ name: string; execute: (input: unknown) => Promise<void> }> = [];
  const toolHooks = new Map<string, Array<(event: any) => unknown>>();
  const sessionHooks = new Map<string, (event: any) => unknown>();
  const channels: Channel[] = [];
  const prompts: any[] = [];
  const reports: any[] = [];
  const removals: any[] = [];
  const switches: any[] = [];
  const agent: any = { permissions: [] };
  let permissionHook: ((event: any) => unknown) | undefined;
  let childGate = deferred<void>();

  const session = {
    get: async (input: any) => ({ id: input.sessionID, model: MODEL }),
    create: async (input: any) => {
      switches.push({ method: "create", input });
      return { id: "builder-child" };
    },
    switchAgent: async (input: any) => {
      switches.push({ method: "switchAgent", input });
    },
    switchModel: async (input: any) => {
      switches.push({ method: "switchModel", input });
    },
    prompt: async (input: any) => {
      prompts.push(input);
      if (input.sessionID === "builder-child") return childGate.promise;
      return { data: {} };
    },
    wait: async () => undefined,
    context: async () => [{ content: [{ type: "text", text: "builder says done" }] }],
    remove: async (input: any) => {
      removals.push(input);
    },
    synthetic: async (input: any) => {
      reports.push(input);
      return { data: {} };
    },
    hook: async (name: string, callback: (event: any) => unknown) => {
      sessionHooks.set(name, callback);
      return { dispose: async () => {} };
    },
  };

  const ctx = {
    location: { directory },
    agent: {
      transform: async (callback: (editor: any) => void) => {
        callback({
          update: (_id: string, update: (value: any) => void) => update(agent),
          get: () => agent,
        });
        return { dispose: async () => {} };
      },
    },
    permission: {
      hook: async (name: string, callback: (event: any) => unknown) => {
        if (name === "evaluate") permissionHook = callback;
        return { dispose: async () => {} };
      },
    },
    tool: {
      hook: async (name: string, callback: (event: any) => unknown) => {
        const list = toolHooks.get(name) ?? [];
        list.push(callback);
        toolHooks.set(name, list);
        return { dispose: async () => {} };
      },
      transform: async () => ({ dispose: async () => {} }),
    },
    command: {
      transform: async (callback: (editor: { add: (command: any) => void }) => void) => {
        callback({ add: (command) => commands.push(command) });
        return { dispose: async () => {} };
      },
    },
    skill: {
      transform: async (callback: (editor: { add: (skill: unknown) => void }) => void) => {
        callback({ add: () => {} });
        return { dispose: async () => {} };
      },
    },
    session,
    vcs: {
      diff: async () => ({
        data: [{ file: "src/a.ts", patch: "@@ patch", additions: 1, deletions: 0, status: "modified" }],
      }),
    },
    event: {
      subscribe: (options: { types?: readonly string[]; signal?: AbortSignal }) => {
        const channel = makeChannel(options?.types ?? [], options?.signal);
        channels.push(channel);
        return channel.iterable;
      },
    },
  } as any;

  const run = async (sessionID: string, text: string): Promise<void> => {
    const command = commands.find((candidate) => candidate.name === "compagnon");
    assert.ok(command);
    await command.execute({ sessionID, prompt: { text }, delivery: "queue" });
  };
  const executeAfter = async (event: any): Promise<void> => {
    for (const callback of toolHooks.get("execute.after") ?? []) await callback(event);
  };
  const emit = async (event: { type: string; data?: Record<string, unknown> }): Promise<void> => {
    for (const channel of channels) if (channel.types.includes(event.type)) channel.push(event);
    await tick();
  };
  return {
    ctx,
    agent,
    run,
    executeAfter,
    emit,
    sessionHooks,
    prompts,
    reports,
    removals,
    switches,
    channels,
    getPermissionHook: () => permissionHook,
    resolveChild: () => childGate.resolve(),
    resetChildGate: () => {
      childGate = deferred<void>();
    },
  };
}

async function startBuilderApproval(mock: ReturnType<typeof makePluginCtx>, sessionID = "s1"): Promise<void> {
  await mock.executeAfter({
    tool: "question",
    sessionID,
    id: `call-${sessionID}`,
    status: "completed",
    input: { question: "Implement the step" },
    result: { output: "Implement this step" },
  });
  await waitFor(
    () => mock.prompts.some((prompt) => prompt.sessionID === "builder-child"),
    "builder child prompt",
  );
}

test("plugin: approval starts one native builder; gate bypasses the child, not the parent", async () => {
  await withSandbox(async (project) => {
    const mock = makePluginCtx(project);
    const cleanup = await plugin.setup(mock.ctx);
    assert.equal(typeof cleanup, "function");
    try {
      await mock.run("s1", "gate on");
      await startBuilderApproval(mock);
      const childPrompt = mock.prompts.find((prompt) => prompt.sessionID === "builder-child");
      assert.equal(childPrompt?.text, "Implement the step — approved option: Implement this step");

      const permission = mock.getPermissionHook();
      assert.ok(permission);
      const cwd = project;
      const childEvent: any = {
        sessionID: "builder-child",
        action: "edit",
        resources: [],
        metadata: { path: path.join(cwd, "src", "a.ts") },
        effect: "ask",
      };
      await permission!(childEvent);
      assert.equal(childEvent.effect, "ask", "builder child must bypass the gate");
      assert.equal(childEvent.message, undefined);

      const parentEvent: any = {
        sessionID: "s1",
        action: "edit",
        resources: [],
        metadata: { path: path.join(cwd, "src", "a.ts") },
        effect: "ask",
      };
      await permission!(parentEvent);
      assert.equal(parentEvent.effect, "deny", "parent gate stays armed with budget 0");

      // context hook skips the builder child
      const system: Array<{ type: string; text: string }> = [];
      await mock.sessionHooks.get("context")?.({ sessionID: "builder-child", system });
      assert.equal(system.length, 0);

      // capture hook and turn flush skip the builder child
      await mock.executeAfter({
        tool: "write",
        sessionID: "builder-child",
        status: "completed",
        result: { content: "Successfully wrote to src/a.ts" },
      });
      await mock.emit({ type: "session.step.ended", data: { sessionID: "builder-child" } });
      const { loadDeck } = await import("../src/deck.ts");
      const { compagnonDir } = await import("../src/config.ts");
      assert.equal(
        loadDeck(compagnonDir()).activity.filter((entry) => entry.kind === "mutation").length,
        0,
      );

      mock.resolveChild();
      await waitFor(() => mock.reports.length > 0, "builder report");
      assert.equal(mock.reports[0]?.sessionID, "s1");
      assert.equal(mock.reports[0]?.description, "compagnon-builder-report");
      assert.match(mock.reports[0]?.text ?? "", /Builder report/);
      assert.equal(mock.removals.some((removal) => removal.sessionID === "builder-child"), true);

      // after removal the child is no longer bypassed: arm its own per-session gate
      await mock.run("builder-child", "gate on");
      const afterEvent: any = { ...childEvent, effect: "ask" };
      await permission!(afterEvent);
      assert.equal(afterEvent.effect, "deny", "a non-builder session is gated by its own state");
    } finally {
      mock.resolveChild();
      if (typeof cleanup === "function") await cleanup();
    }
  });
});

test("plugin: session.deleted parent removes the builder child, never the parent", async () => {
  await withSandbox(async (project) => {
    const mock = makePluginCtx(project);
    const cleanup = await plugin.setup(mock.ctx);
    try {
      await startBuilderApproval(mock);
      await mock.emit({ type: "session.deleted", data: { sessionID: "s1" } });
      await waitFor(
        () => mock.removals.some((removal) => removal.sessionID === "builder-child"),
        "child removal",
      );
      assert.equal(mock.removals.some((removal) => removal.sessionID === "s1"), false);
    } finally {
      mock.resolveChild();
      if (typeof cleanup === "function") await cleanup();
    }
  });
});

test("plugin: agent transform updates the builder agent; empty builder config is ignored", async () => {
  await withSandbox(async (project) => {
    const mock = makePluginCtx(project);
    const cleanup = await plugin.setup(mock.ctx);
    try {
      assert.equal(mock.agent.mode, "subagent");
      assert.equal(mock.agent.system, BUILDER_PROMPT);
      assert.ok(
        mock.agent.permissions.some(
          (permission: any) =>
            permission.action === "subagent" && permission.resource === "*" && permission.effect === "deny",
        ),
      );
      assert.equal("model" in mock.agent, false);
      // no `/compagnon builder` subcommand: it must not prompt or throw
      const before = mock.prompts.length;
      await mock.run("s1", "builder");
      assert.equal(mock.prompts.length, before);
    } finally {
      if (typeof cleanup === "function") await cleanup();
    }
  });
});
