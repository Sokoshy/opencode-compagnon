/**
 * Phase 4 — permission gate glue + real `/compagnon` subcommands.
 *
 * Covers the deny-only composition (`gatePermissionReason`), the level 3+
 * shape-check placement (before budget consumption), the shared memory-only
 * gate state (`approveStep`/`ship`/`setEnabled`), and the command handlers.
 * The real `~/.compagnon` is never touched: `node:os` is mocked like the
 * existing command tests do (Bun caches `os.homedir()`).
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin";

// @ts-expect-error Bun runtime provides bun:test; tsconfig includes node types only
const { mock } = await import("bun:test");

let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-gate-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

const {
  canonicalGateTool,
  canonicalGateToolForPermission,
  gatePermissionReason,
  permissionGateInput,
  permissionGateInputs,
  shapeCheckForPermission,
} = await import("../src/permission-gate.ts");
const {
  MUTATION_BUDGET,
  approveStep,
  createGateState,
  setEnabled,
  ship,
} = await import("../src/gate.ts");
const { createQuestionApproval } = await import("../src/question.ts");
const { default: plugin } = await import("../src/index.ts");

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const NOW = 1_800_000_000_000; // fixed clock: ship/budget tests are deterministic
const LEVEL_1 = 1;

interface EvalEvent {
  sessionID: string;
  action: string;
  resources: ReadonlyArray<string>;
  metadata?: Record<string, unknown>;
  effect: string;
  message?: string;
}

function permEvent(partial: Partial<EvalEvent> = {}): EvalEvent {
  return {
    sessionID: "s1",
    action: "edit",
    resources: [],
    metadata: {},
    effect: "ask",
    ...partial,
  };
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withSandbox(fn: (project: string) => Promise<void>): Promise<void> {
  sandboxHome = tmp("compagnon-gate-home-");
  return fn(tmp("compagnon-gate-project-"));
}

function configFile(): string {
  return path.join(sandboxHome, ".compagnon", "opencode", "config.json");
}

function gateReason(
  state: ReturnType<typeof createGateState>,
  event: EvalEvent,
  opts: { now?: number; level?: number; isOff?: (sid: string) => boolean; cwd?: string } = {},
): string | null {
  const cwd = opts.cwd ?? tmp("compagnon-gate-cwd-");
  return gatePermissionReason(state, event, {
    cwd,
    pkgDir: PKG_DIR,
    now: opts.now ?? NOW,
    level: opts.level ?? LEVEL_1,
    isOff: opts.isOff ?? (() => false),
  });
}

// ---------------------------------------------------------------------------
// Canonical mapping + real input fields
// ---------------------------------------------------------------------------

test("canonicalGateTool: only the gated writable actions are mapped", () => {
  for (const [action, canonical] of [
    ["shell", "bash"],
    ["bash", "bash"],
    ["powershell", "bash"],
    ["patch", "edit"],
    ["apply_patch", "edit"],
    ["write", "edit"],
    ["write_file", "edit"],
    ["create_file", "edit"],
    ["delete_file", "edit"],
    ["edit", "edit"],
    ["replace", "replace"],
    ["replace_match", "replace_match"],
    ["insert", "insert"],
    ["copy", "copy"],
    ["copy_file", "copy"],
    ["move", "move"],
    ["move_file", "move"],
    ["undo_last_change", "undo_last_change"],
  ] as const) {
    assert.equal(canonicalGateTool(action), canonical, action);
  }
  for (const action of ["read", "grep", "question", "webfetch", "subagent", "execute", "unknown", "codemode", ""]) {
    assert.equal(canonicalGateTool(action), null, action);
  }
  assert.equal(canonicalGateTool(undefined as unknown as string), null);
});

test("canonicalGateToolForPermission: unknown path-like payload maps to edit; read-only stays unrouted", () => {
  assert.equal(canonicalGateToolForPermission(permEvent({ action: "apply_patch" })), "edit");
  assert.equal(
    canonicalGateToolForPermission(permEvent({ action: "mystery_write", resources: ["/etc/passwd"] })),
    "edit",
  );
  assert.equal(
    canonicalGateToolForPermission(permEvent({ action: "mystery_write", metadata: { path: "src/a.ts" } })),
    "edit",
  );
  assert.equal(canonicalGateToolForPermission(permEvent({ action: "mystery_write", resources: ["echo hi"] })), null);
  assert.equal(canonicalGateToolForPermission(permEvent({ action: "read", resources: ["/etc/passwd"] })), null);
  assert.equal(canonicalGateToolForPermission(permEvent({ action: "grep", resources: ["src/a.ts"] })), null);
});

test("permissionGateInput: real strings only, metadata first then resources[0]", () => {
  assert.deepEqual(permissionGateInput(permEvent({ action: "edit", metadata: { path: "/a.ts" } }), "edit"), {
    path: "/a.ts",
  });
  assert.deepEqual(permissionGateInput(permEvent({ action: "edit", metadata: { filePath: "/b.ts" } }), "edit"), {
    path: "/b.ts",
  });
  assert.deepEqual(permissionGateInput(permEvent({ action: "edit", metadata: { file: "/c.ts" } }), "edit"), {
    path: "/c.ts",
  });
  assert.deepEqual(permissionGateInput(permEvent({ action: "edit", resources: ["/r.ts"] }), "edit"), {
    path: "/r.ts",
  });
  assert.deepEqual(permissionGateInput(permEvent({ action: "bash", metadata: { command: "rm x" } }), "bash"), {
    command: "rm x",
  });
  assert.deepEqual(permissionGateInput(permEvent({ action: "bash", metadata: { cmd: "rm y" } }), "bash"), {
    command: "rm y",
  });
  assert.deepEqual(permissionGateInput(permEvent({ action: "bash", resources: ["rm z"] }), "bash"), {
    command: "rm z",
  });
  // no invented object: non-string values are ignored
  assert.deepEqual(
    permissionGateInput(permEvent({ metadata: { path: 42, command: null }, resources: [] }), "edit"),
    {},
  );
  assert.deepEqual(permissionGateInput(permEvent({ resources: [] }), "bash"), {});
});

test("permissionGateInputs: every resource is a target, metadata first, duplicates dropped", () => {
  assert.deepEqual(
    permissionGateInputs(permEvent({ action: "shell", resources: ["echo hi", "rm -rf /tmp/x"] }), "bash"),
    [{ command: "echo hi" }, { command: "rm -rf /tmp/x" }],
  );
  assert.deepEqual(
    permissionGateInputs(permEvent({ action: "edit", metadata: { path: "/a.ts" }, resources: ["/a.ts", "/b.ts"] }), "edit"),
    [{ path: "/a.ts" }, { path: "/b.ts" }],
  );
  assert.deepEqual(permissionGateInputs(permEvent({ metadata: { command: "rm a" }, resources: ["rm a"] }), "bash"), [
    { command: "rm a" },
  ]);
  assert.deepEqual(permissionGateInputs(permEvent({ resources: [42 as unknown as string, "/x.ts"] }), "edit"), [
    { path: "/x.ts" },
  ]);
});

// ---------------------------------------------------------------------------
// Deny-only composition
// ---------------------------------------------------------------------------

test("gate off → allow (reason null) whatever the write", () => {
  const state = createGateState(false);
  const cwd = tmp("compagnon-gate-off-");
  const reason = gateReason(state, permEvent({ metadata: { path: path.join(cwd, "src", "a.ts") } }), { cwd });
  assert.equal(reason, null);
  assert.equal(state.budget, 0);
});

test("gate on, edit not exempted, budget 0 → deny with the gate reason", () => {
  const state = createGateState(true);
  const cwd = tmp("compagnon-gate-deny-");
  const reason = gateReason(state, permEvent({ metadata: { path: path.join(cwd, "src", "a.ts") } }), { cwd });
  assert.ok(reason);
  assert.match(reason, /checkpoint/i);
  assert.match(reason, /\/compagnon ship/i);
  assert.match(reason, /\/compagnon gate off/i);
  assert.match(reason, /\[compagnon gate\]/);
  assert.equal(state.budget, 0);
});

test("path exemptions: .compagnon/** and ~/.compagnon/opencode/** pass without budget", () => {
  const state = createGateState(true);
  const cwd = tmp("compagnon-gate-exempt-");
  for (const p of [
    path.join(cwd, ".compagnon", "notes.md"),
    path.join(sandboxHome, ".compagnon", "opencode", "config.json"),
  ]) {
    assert.equal(gateReason(state, permEvent({ metadata: { path: p } }), { cwd }), null, p);
  }
  assert.equal(state.budget, 0);
});

test("carve-outs and symlinks are never exempted", () => {
  const state = createGateState(true);
  const cwd = tmp("compagnon-gate-carve-");
  for (const p of [
    path.join(PKG_DIR, ".git", "config"),
    path.join(PKG_DIR, ".gitignore"),
  ]) {
    assert.ok(gateReason(state, permEvent({ metadata: { path: p } }), { cwd }), p);
  }

  const symlinkCwd = tmp("compagnon-gate-symlink-");
  const outside = tmp("compagnon-gate-outside-");
  fs.symlinkSync(outside, path.join(symlinkCwd, ".compagnon"));
  const reason = gateReason(
    state,
    permEvent({ metadata: { path: path.join(symlinkCwd, ".compagnon", "x.md") } }),
    { cwd: symlinkCwd },
  );
  assert.ok(reason);
});

test("budget: approveStep gives exactly MUTATION_BUDGET mutations then denies", () => {
  assert.equal(MUTATION_BUDGET, 10);
  const state = createGateState(true);
  approveStep(state);
  assert.equal(state.budget, MUTATION_BUDGET);
  const cwd = tmp("compagnon-gate-budget-");
  const event = permEvent({ metadata: { path: path.join(cwd, "src", "a.ts") } });
  for (let i = 1; i <= MUTATION_BUDGET; i++) {
    assert.equal(gateReason(state, event, { cwd }), null, `mutation ${i}`);
    assert.equal(state.budget, MUTATION_BUDGET - i);
  }
  assert.ok(gateReason(state, event, { cwd }), "the 11th mutation must be denied");
  assert.equal(state.budget, 0);
});

test("approveStep is shared with createQuestionApproval's state", () => {
  const state = createGateState(true);
  const approval = createQuestionApproval(() => false, state);
  assert.equal(approval.gateState, state);
  assert.equal(state.budget, 0);
  assert.equal(approval.approveImplementationCheckpoint("s1", {}), true);
  assert.equal(state.budget, MUTATION_BUDGET);
  // default remains off (Phase 4 invariant), budget still granted on approval
  const defaultApproval = createQuestionApproval(() => false);
  assert.equal(defaultApproval.gateState.enabled, false);
});

test("ship opens the window, then expiry re-arms; setEnabled(false) allows", () => {
  const cwd = tmp("compagnon-gate-ship-");
  const event = permEvent({ metadata: { path: path.join(cwd, "src", "a.ts") } });
  const state = createGateState(true);
  ship(state, 5, "urgent", NOW);
  assert.equal(gateReason(state, event, { cwd, now: NOW + 60_000 }), null);
  assert.ok(gateReason(state, event, { cwd, now: NOW + 6 * 60_000 }));

  const disabled = createGateState(true);
  setEnabled(disabled, false);
  assert.equal(gateReason(disabled, event, { cwd }), null);
});

test("no-op off: gate disabled for off sessions; unknown actions stay untouched", () => {
  const state = createGateState(true);
  const cwd = tmp("compagnon-gate-off-session-");
  const event = permEvent({ metadata: { path: path.join(cwd, "src", "a.ts") } });
  assert.equal(gateReason(state, event, { cwd, isOff: (sid) => sid === "s1" }), null);
  assert.equal(state.budget, 0);
  assert.equal(gateReason(state, permEvent({ action: "question" }), { cwd }), null);
});

test("multi-resources: every shell command and every edit path is gated", () => {
  const state = createGateState(true);
  const cwd = tmp("compagnon-gate-multi-");

  assert.ok(
    gateReason(state, permEvent({ action: "shell", resources: ["echo hi", "rm -rf /tmp/x"] }), { cwd }),
    "a clean first command must not whitelist a mutating second one",
  );
  assert.ok(
    gateReason(state, permEvent({ action: "edit", resources: [".compagnon/a.md", "/etc/passwd"] }), { cwd }),
    "an exempt first path must not whitelist a non-exempt second one",
  );
  assert.equal(state.budget, 0, "denies consume no budget");

  assert.equal(
    gateReason(state, permEvent({ action: "edit", resources: [".compagnon/a.md", path.join(cwd, ".compagnon", "b.md")] }), {
      cwd,
    }),
    null,
    "all paths exempt → allow without budget",
  );
  assert.equal(state.budget, 0);

  const funded = createGateState(true);
  approveStep(funded);
  assert.equal(
    gateReason(funded, permEvent({ action: "edit", resources: [path.join(cwd, "a.ts"), path.join(cwd, "b.ts")] }), {
      cwd,
    }),
    null,
  );
  assert.equal(funded.budget, MUTATION_BUDGET - 1, "one event consumes at most one budget unit");
});

test("redirect-only exempt target never whitelists a mutant command", () => {
  const state = createGateState(true);
  const cwd = tmp("compagnon-gate-redirect-");
  assert.ok(
    gateReason(
      state,
      permEvent({ action: "shell", resources: ["python3 -c 'open(\"/etc/x\",\"w\")' > .compagnon/log"] }),
      { cwd },
    ),
    "a mutant without its own target is not exempted by an exempt redirect",
  );
  assert.equal(state.budget, 0);
  assert.equal(
    gateReason(
      createGateState(true),
      permEvent({ action: "shell", resources: ["echo hi > .compagnon/log"] }),
      { cwd },
    ),
    null,
    "a safe reader redirecting into .compagnon stays allowed",
  );
});

test("shell without an inspectable command is denied explicitly, never allowed", () => {
  const state = createGateState(true);
  approveStep(state);
  for (const event of [
    permEvent({ action: "shell", resources: [], metadata: {} }),
    permEvent({ action: "bash", resources: [], metadata: { command: "   " } }),
    permEvent({ action: "powershell", resources: [] }),
  ]) {
    const reason = gateReason(state, event);
    assert.ok(reason, event.action);
    assert.match(reason, /shell command not inspectable/);
  }
  assert.equal(state.budget, MUTATION_BUDGET, "an uninspectable shell consumes no budget");
});

test("apply_patch and unknown path-like actions are gated through edit", () => {
  const state = createGateState(true);
  const cwd = tmp("compagnon-gate-aliases-");
  const file = path.join(cwd, "src", "a.ts");

  assert.ok(gateReason(state, permEvent({ action: "apply_patch", metadata: { path: file } }), { cwd }));
  assert.ok(gateReason(state, permEvent({ action: "mystery_write", resources: [file] }), { cwd }));
  assert.equal(
    gateReason(state, permEvent({ action: "mystery_read", resources: ["read-only text"] }), { cwd }),
    null,
    "unmapped action without a path-like resource stays fail-open",
  );

  const deleted = gateReason(state, permEvent({ action: "delete_file", resources: [file] }), { cwd, level: 3 });
  assert.ok(deleted);
  assert.doesNotMatch(deleted, /shape check unavailable/, "a deletion carries no added text");
});

test("effect=deny: no decision and no budget consumption; ask is still evaluated", () => {
  const state = createGateState(true);
  approveStep(state);
  const cwd = tmp("compagnon-gate-effect-");
  const file = path.join(cwd, "src", "a.ts");

  assert.equal(gateReason(state, permEvent({ metadata: { path: file }, effect: "deny" }), { cwd }), null);
  assert.equal(state.budget, MUTATION_BUDGET);

  assert.equal(gateReason(state, permEvent({ metadata: { path: file }, effect: "ask" }), { cwd }), null);
  assert.equal(state.budget, MUTATION_BUDGET - 1);
});

// ---------------------------------------------------------------------------
// Level 3+ shape-check (before the budget)
// ---------------------------------------------------------------------------

const BODY_TS = [
  "export function total(order: Order): number {",
  "  let sum = 0;",
  "  for (const line of order.lines) {",
  "    sum += line.price * line.quantity;",
  "  }",
  "  return sum;",
  "}",
].join("\n");

const BODY_DIFF = ["--- a/app.ts", "+++ b/app.ts", ...BODY_TS.split("\n").map((line) => `+${line}`)].join("\n");

test("shape level 3: a 4+ statement edit is denied before spending budget", () => {
  const state = createGateState(true);
  approveStep(state);
  const cwd = tmp("compagnon-gate-shape-");
  const event = permEvent({ metadata: { path: path.join(cwd, "src", "app.ts"), content: BODY_TS } });
  const reason = gateReason(state, event, { cwd, level: 3 });
  assert.ok(reason);
  assert.match(reason, /level 3\+/i);
  assert.match(reason, /hint ladder/i);
  assert.equal(state.budget, MUTATION_BUDGET, "a shape refusal must not consume budget");

  const shipped = createGateState(true);
  ship(shipped, 5, "urgent", NOW);
  assert.ok(
    gateReason(shipped, event, { cwd, level: 3, now: NOW + 60_000 }),
    "ship disarms the gate, not the level shape-check",
  );

  // text-write hashline tools share the same added-text shape-check
  for (const canonical of ["replace", "replace_match", "insert"]) {
    const ev = permEvent({ metadata: { path: path.join(cwd, "app.ts"), text: BODY_TS } });
    assert.ok(shapeCheckForPermission(ev, canonical, 3), canonical);
  }

  // direct glue: every added-text channel is collected
  for (const metadata of [
    { path: path.join(cwd, "app.ts"), text: BODY_TS },
    { path: path.join(cwd, "app.ts"), replacement: BODY_TS },
    { path: path.join(cwd, "app.ts"), newText: BODY_TS },
    { path: path.join(cwd, "app.ts"), edits: [{ newText: BODY_TS }] },
    { path: path.join(cwd, "app.ts"), edits: [{ text: BODY_TS }] },
    { path: path.join(cwd, "app.ts"), diff: BODY_DIFF },
    { path: path.join(cwd, "app.ts"), files: [{ content: BODY_TS }] },
    { path: path.join(cwd, "app.ts"), file: { content: BODY_TS } },
  ]) {
    assert.ok(shapeCheckForPermission(permEvent({ metadata }), "edit", 3), JSON.stringify(Object.keys(metadata)));
  }
});

test("shape level 2 and level 0: no shape deny; level 0 does not disable the gate", () => {
  const state = createGateState(true);
  approveStep(state);
  const cwd = tmp("compagnon-gate-shape-low-");
  const event = permEvent({ metadata: { path: path.join(cwd, "app.ts"), content: BODY_TS } });
  assert.equal(gateReason(state, event, { cwd, level: 2 }), null);
  assert.equal(shapeCheckForPermission(event, "edit", 2), null);
  assert.equal(shapeCheckForPermission(event, "edit", 0), null);

  const armed = createGateState(true); // level 0 leaves the gate alone
  assert.ok(gateReason(armed, event, { cwd, level: 0 }));
});

test("shape: level 3 edit without provable added text is refused, not fail-open", () => {
  const state = createGateState(true);
  approveStep(state);
  const cwd = tmp("compagnon-gate-shape-empty-");
  const event = permEvent({ metadata: { path: path.join(cwd, "app.ts") } });
  const reason = gateReason(state, event, { cwd, level: 3 });
  assert.ok(reason);
  assert.match(reason, /shape check unavailable at level 3/);
  assert.equal(state.budget, MUTATION_BUDGET, "the refusal consumes no budget");
  assert.equal(shapeCheckForPermission(event, "edit", 2), null);
});

test("shape: level 3 shell code-file mutant denied, read-only and non-code allowed", () => {
  const denied = "cat > src/app.ts <<'EOF'\nexport function f(){a();b();c();d();}\nEOF";
  assert.ok(shapeCheckForPermission(permEvent({ action: "bash", metadata: { command: denied } }), "bash", 3));
  for (const command of ["git status", "cat script.ts", "npm test", "echo hi > .compagnon/notes.md"]) {
    assert.equal(
      shapeCheckForPermission(permEvent({ action: "bash", metadata: { command } }), "bash", 3),
      null,
      command,
    );
  }
  // undo/copy/move code protections
  assert.ok(shapeCheckForPermission(permEvent({ action: "undo_last_change" }), "undo_last_change", 3));
  assert.ok(
    shapeCheckForPermission(
      permEvent({ action: "copy", metadata: { path: "src/app.ts" } }),
      "copy",
      3,
    ),
  );
  assert.equal(
    shapeCheckForPermission(
      permEvent({ action: "copy", metadata: { path: ".compagnon/notes.md" } }),
      "copy",
      3,
    ),
    null,
  );
});

// ---------------------------------------------------------------------------
// Plugin hook + commands (sandboxed HOME)
// ---------------------------------------------------------------------------

type RegisteredCommand = { name: string; execute: (input: unknown) => Promise<void> };
type PermissionHook = (event: EvalEvent) => unknown;
type PromptPayload = { sessionID?: string; text?: string; delivery?: string };
type HookCallback = (event: { sessionID: string; system: Array<{ type: string; text: string }> }) => unknown;

function makeCtx(directory: string) {
  const commands: RegisteredCommand[] = [];
  const prompts: PromptPayload[] = [];
  const permissionHooks = new Map<string, PermissionHook>();

  const ctx = {
    location: { directory },
    permission: {
      hook: async (name: string, callback: PermissionHook) => {
        permissionHooks.set(name, callback);
        return { dispose: async () => {} };
      },
    },
    tool: {
      hook: async () => ({ dispose: async () => {} }),
      transform: async () => ({ dispose: async () => {} }),
    },
    command: {
      transform: async (callback: (editor: { add: (command: RegisteredCommand) => void }) => void) => {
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
    session: {
      hook: async (name: string, callback: HookCallback) => {
        return { dispose: async () => {} };
      },
      prompt: async (input: PromptPayload) => {
        prompts.push(input);
        return { data: {} };
      },
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {},
      }),
    },
  } as unknown as Plugin.Context;

  const command = (): RegisteredCommand => {
    const found = commands.find((candidate) => candidate.name === "compagnon");
    assert.ok(found, "/compagnon is always registered");
    return found;
  };
  const evaluate = (): PermissionHook => {
    const hook = permissionHooks.get("evaluate");
    assert.ok(hook, "permission evaluate hook is registered");
    return hook;
  };
  const run = async (sessionID: string, text: string): Promise<void> => {
    await command().execute({ sessionID, prompt: { text }, delivery: "queue" });
  };
  return { ctx, prompts, evaluate, run };
}

test("permission hook is deny-only: off/unknown/off-session leave effect and message untouched", async () => {
  await withSandbox(async (project) => {
    const { ctx, evaluate, run } = makeCtx(project);
    await plugin.setup(ctx);
    const perm = evaluate();
    const cwd = project;

    // gate off by default
    let event = permEvent({ action: "edit", metadata: { path: path.join(cwd, "src", "a.ts") } });
    await perm(event);
    assert.equal(event.effect, "ask");
    assert.equal(event.message, undefined);

    // unknown action, gate still off
    event = permEvent({ action: "question", effect: "deny", message: "keep" });
    await perm(event);
    assert.equal(event.effect, "deny");
    assert.equal(event.message, "keep");

    // unknown action with the gate armed: still untouched (deny-only)
    await run("s1", "gate on");
    event = permEvent({ action: "question", effect: "ask" });
    await perm(event);
    assert.equal(event.effect, "ask");
    assert.equal(event.message, undefined);
  });
});

test("gate on/off is memory-only; level 0, mode off and pause never cut the gate", async () => {
  await withSandbox(async (project) => {
    const { ctx, evaluate, run, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const perm = evaluate();
    const cwd = project;
    const edit = (): EvalEvent =>
      permEvent({ action: "edit", metadata: { path: path.join(cwd, "src", "a.ts") } });

    await run("s1", "gate on");
    assert.match(prompts.at(-1)?.text ?? "", /gate: on/i);
    assert.equal(fs.existsSync(configFile()), false, "gate on must not write config");

    let event = edit();
    await perm(event);
    assert.equal(event.effect, "deny");
    assert.ok(event.message);

    await run("s1", "level 0");
    assert.equal(JSON.parse(fs.readFileSync(configFile(), "utf8")).gate, "off");
    event = edit();
    await perm(event);
    assert.equal(event.effect, "deny", "level 0 must not cut the gate");

    await run("s1", "mode off");
    event = edit();
    await perm(event);
    assert.equal(event.effect, "deny", "mode off must not cut the gate");

    await run("s1", "pause");
    event = edit();
    await perm(event);
    assert.equal(event.effect, "deny", "pause is a no-op and must not cut the gate");

    await run("s1", "gate off");
    event = edit();
    await perm(event);
    assert.equal(event.effect, "ask");
  });
});

test("ship 5 reason opens the window; ship without reason prints usage", async () => {
  await withSandbox(async (project) => {
    const { ctx, evaluate, run, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const perm = evaluate();
    const cwd = project;

    await run("s1", "gate on");

    await run("s1", "ship");
    assert.match(prompts.at(-1)?.text ?? "", /usage/i);
    assert.match(prompts.at(-1)?.text ?? "", /reason/i);

    let event = permEvent({ action: "edit", metadata: { path: path.join(cwd, "src", "a.ts") } });
    await perm(event);
    assert.equal(event.effect, "deny", "ship without a reason must not open a window");

    await run("s1", "ship 5 hotfix");
    assert.match(prompts.at(-1)?.text ?? "", /ship/i);
    assert.match(prompts.at(-1)?.text ?? "", /hotfix/);

    event = permEvent({ action: "edit", metadata: { path: path.join(cwd, "src", "a.ts") } });
    await perm(event);
    assert.equal(event.effect, "ask", "ship must allow without spending budget");

    // the ship window is still open; status reports the gate and the budget
    await run("s1", "status");
    const status = prompts.at(-1)?.text ?? "";
    assert.match(status, /gate on/i);
    assert.match(status, /budget/i);
    assert.match(status, /ship/i);
    assert.match(status, /mode/i);
    assert.match(status, /level/i);
  });
});

test("off clears the per-session permission gate; on leaves it off until re-armed; status reports off", async () => {
  await withSandbox(async (project) => {
    const { ctx, evaluate, run, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const perm = evaluate();
    const cwd = project;

    await run("s1", "gate on");
    await run("s1", "off");

    const event = permEvent({ action: "edit", metadata: { path: path.join(cwd, "src", "a.ts") }, effect: "ask", message: "keep" });
    await perm(event);
    assert.equal(event.effect, "ask");
    assert.equal(event.message, "keep");

    await run("s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /session off/i);
    assert.match(prompts.at(-1)?.text ?? "", /gate/i);

    await run("s1", "on");
    await perm(event);
    assert.equal(event.effect, "ask", "off cleared the gate and on does not re-arm it");
    await run("s1", "gate on");
    await perm(event);
    assert.equal(event.effect, "deny", "re-arming the same session restores the deny");
  });
});

test("level and mode persist; gate/ship stay out of config", async () => {
  await withSandbox(async (project) => {
    const { ctx, run } = makeCtx(project);
    await plugin.setup(ctx);

    await run("s1", "level 3");
    let cfg = JSON.parse(fs.readFileSync(configFile(), "utf8"));
    assert.equal(cfg.level, 3);
    assert.equal(cfg.mode, "sidecar");
    assert.equal(cfg.gate, "off");

    await run("s1", "mode off");
    cfg = JSON.parse(fs.readFileSync(configFile(), "utf8"));
    assert.equal(cfg.mode, "off");
    assert.equal(cfg.level, 0);
    assert.equal(cfg.gate, "off");
  });
});

test("config.gate is never loaded: a stored `on` does not arm the memory gate", async () => {
  await withSandbox(async (project) => {
    fs.mkdirSync(path.dirname(configFile()), { recursive: true });
    fs.writeFileSync(configFile(), JSON.stringify({ gate: "on", level: 1, mode: "sidecar" }), "utf8");

    const { ctx, evaluate, run, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const event = permEvent({ action: "edit", metadata: { path: path.join(project, "src", "a.ts") } });
    await evaluate()(event);
    assert.equal(event.effect, "ask", "config.gate must not arm the gate");

    await run("s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /gate off/i);
  });
});

test("status works without a state directory and reports gate/budget/state/pending", async () => {
  await withSandbox(async (project) => {
    const { ctx, run, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    await run("s1", "status");
    const status = prompts.at(-1)?.text ?? "";
    assert.match(status, /gate/i);
    assert.match(status, /budget/i);
    assert.match(status, /state none/i);
    assert.match(status, /pending/i);
    assert.match(status, /mode/i);
    assert.match(status, /level/i);
  });
});
