import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin";

// @ts-expect-error Bun runtime provides bun:test; tsconfig includes node types only
const { mock } = await import("bun:test");

// Bun caches os.homedir(); a temp HOME alone does not sandbox compagnonDir().
// Mock node:os before loading the plugin so the real ~/.compagnon is never touched.
let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-scaffold-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

const { default: plugin, COMPACT_INSTRUCTIONS, SKILL_DIR } = await import("../src/index.ts");

type RegisteredCommand = {
  name: string;
  description?: string;
  execute: (input: unknown) => Promise<void>;
};

type HookCallback = (event: any) => unknown | Promise<unknown>;

interface RegisteredSkill {
  id: string;
  name: string;
  description?: string;
  autoinvoke?: boolean;
  path: string;
  content: string;
}

/** Minimal Plugin.Context mock capturing transforms + session hooks. */
function makeCtx(directory: string) {
  const commands: RegisteredCommand[] = [];
  const skills: RegisteredSkill[] = [];
  const tools: Array<{ name: string }> = [];
  const hooks = new Map<string, HookCallback>();
  let syntheticCalled = false;

  const ctx = {
    location: { directory },
    permission: {
      hook: async () => ({ dispose: async () => {} }),
    },
    tool: {
      hook: async () => ({ dispose: async () => {} }),
      transform: async (callback: (editor: { add: (tool: { name: string }) => void }) => void) => {
        callback({ add: (tool) => tools.push(tool) });
        return { dispose: async () => {} };
      },
    },
    event: {
      // minimal AsyncIterable; ends immediately
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {},
      }),
    },
    skill: {
      transform: async (callback: (editor: { add: (s: RegisteredSkill) => void }) => void) => {
        callback({ add: (s) => skills.push(s) });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async (callback: (editor: { add: (d: RegisteredCommand) => void }) => void) => {
        callback({ add: (d) => commands.push(d) });
        return { dispose: async () => {} };
      },
    },
    session: {
      hook: async (name: string, callback: HookCallback) => {
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
      synthetic: async () => {
        syntheticCalled = true;
      },
    },
  } as unknown as Plugin.Context;

  return {
    ctx,
    commands,
    skills,
    tools,
    hooks,
    isSyntheticCalled: () => syntheticCalled,
  };
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Phase 0 registers /compagnon as a no-op, keeps skill transform, returns cleanup", async () => {
  assert.equal(plugin.id, "compagnon");
  assert.equal(typeof plugin.setup, "function");

  const { ctx, commands, skills, hooks } = makeCtx(tmp("compagnon-phase0-"));
  const cleanup = await plugin.setup(ctx);

  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.name, "compagnon");
  assert.equal(typeof commands[0]?.execute, "function");
  await commands[0]?.execute({});

  // Phase 1 registers context/compaction; the quiz report moved into context.
  assert.equal(hooks.has("prompt"), false);
  assert.equal(typeof hooks.get("context"), "function");
  assert.equal(typeof hooks.get("compaction"), "function");

  assert.equal(typeof cleanup, "function");
  if (typeof cleanup === "function") await cleanup();
});

test("ctx.skill.transform registers compagnon + compagnon-review (absolute SKILL.md, autoinvoke false)", async () => {
  const { ctx, skills } = makeCtx(tmp("compagnon-skills-"));
  await plugin.setup(ctx);

  const ids = skills.map((s) => s.id).sort();
  assert.deepEqual(ids, ["compagnon", "compagnon-review"]);

  for (const skill of skills) {
    assert.equal(typeof skill.name, "string");
    assert.equal(skill.autoinvoke, false);
    assert.equal(typeof skill.description, "string");
    assert.ok((skill.description ?? "").length > 0);
    assert.equal(path.isAbsolute(skill.path), true);
    assert.equal(path.basename(skill.path), "SKILL.md");
    assert.equal(typeof skill.content, "string");
    assert.ok(skill.content.length > 0);
    assert.equal(fs.existsSync(skill.path), true);
  }

  const compagnon = skills.find((s) => s.id === "compagnon");
  assert.equal(compagnon?.path, path.join(SKILL_DIR, "SKILL.md"));
});

test("Phase 1 context restores pointers, no profile excerpts, no synthetic", async () => {
  const project = tmp("compagnon-project-");
  const stateDir = path.join(project, ".compagnon");
  fs.mkdirSync(stateDir, { recursive: true });
  const profile = path.join(stateDir, "profile.md");
  const secret = "SECRET_PROFILE_EXCERPT_12345";
  fs.writeFileSync(profile, `# Ada\n\nLearning mode: active\n\n${secret}\n`, "utf8");

  sandboxHome = tmp("compagnon-home-");
  try {
    const { ctx, hooks, isSyntheticCalled } = makeCtx(project);
    await plugin.setup(ctx);

    const context = hooks.get("context");
    assert.equal(typeof context, "function");

    const system: Array<{ type: string; text: string }> = [];
    await context!({ sessionID: "s1", system });

    assert.equal(system.length, 3); // Phase 1 + Phase 2 QUESTION_SYSTEM + Phase 3 LEARNING_TOOLS_SYSTEM
    const text = system[0]!.text;
    assert.match(text, /compagnon/);
    assert.match(text, /State directory/);
    assert.match(text, /SKILL\.md/);
    assert.ok(text.includes(stateDir));
    assert.ok(text.includes(SKILL_DIR));
    assert.equal(text.includes(secret), false); // pointers only, no note excerpts
    assert.equal(isSyntheticCalled(), false);
  } finally {
    // sandboxHome is reset at the start of each test; no real HOME is touched.
  }
});

test("Phase 1 context re-reads fresh state on each call (no cache): add/remove paused", async () => {
  const project = tmp("compagnon-nocache-");
  const stateDir = path.join(project, ".compagnon");
  fs.mkdirSync(stateDir, { recursive: true });
  const profile = path.join(stateDir, "profile.md");
  fs.writeFileSync(profile, "# Ada\n\nLearning mode: active\n", "utf8");

  sandboxHome = tmp("compagnon-home-");
  try {
    const { ctx, hooks } = makeCtx(project);
    await plugin.setup(ctx);
    const context = hooks.get("context")!;

    // active → pushed (Phase 1 + Phase 2 QUESTION_SYSTEM + Phase 3 LEARNING_TOOLS_SYSTEM)
    let system: Array<{ type: string; text: string }> = [];
    await context({ sessionID: "s", system });
    assert.equal(system.length, 3);

    // add paused → no-op
    fs.appendFileSync(profile, "\nLearning mode: paused\n", "utf8");
    system = [];
    await context({ sessionID: "s", system });
    assert.equal(system.length, 0);

    // remove paused → pushed again (fresh re-read, no cache)
    fs.writeFileSync(profile, "# Ada\n\nLearning mode: active\n", "utf8");
    system = [];
    await context({ sessionID: "s", system });
    assert.equal(system.length, 3);
  } finally {
    // sandboxHome is reset at the start of each test; no real HOME is touched.
  }
});

test("Phase 1 context no-op when no .compagnon state dir", async () => {
  const project = tmp("compagnon-empty-");
  sandboxHome = tmp("compagnon-home-");
  try {
    const { ctx, hooks, isSyntheticCalled } = makeCtx(project);
    await plugin.setup(ctx);

    const system: Array<{ type: string; text: string }> = [];
    await hooks.get("context")!({ sessionID: "s", system });
    assert.equal(system.length, 0);
    assert.equal(isSyntheticCalled(), false);
  } finally {
    // sandboxHome is reset at the start of each test; no real HOME is touched.
  }
});

test("Phase 1 context no-op when profile inactive (paused)", async () => {
  const project = tmp("compagnon-paused-");
  const stateDir = path.join(project, ".compagnon");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "profile.md"), "# Ada\n\nLearning mode: paused\n", "utf8");

  sandboxHome = tmp("compagnon-home-");
  try {
    const { ctx, hooks } = makeCtx(project);
    await plugin.setup(ctx);

    const system: Array<{ type: string; text: string }> = [];
    await hooks.get("context")!({ sessionID: "s", system });
    assert.equal(system.length, 0);
  } finally {
    // sandboxHome is reset at the start of each test; no real HOME is touched.
  }
});

test("Phase 1 compaction pushes COMPACT_INSTRUCTIONS; pending not approval; no synthetic", async () => {
  const { ctx, hooks, isSyntheticCalled } = makeCtx(tmp("compagnon-compact-"));
  await plugin.setup(ctx);

  const compaction = hooks.get("compaction");
  assert.equal(typeof compaction, "function");

  const system: Array<{ type: string; text: string }> = [];
  await compaction!({ sessionID: "s", system });

  assert.equal(system.length, 1);
  assert.equal(system[0]!.type, "text");
  assert.equal(system[0]!.text, COMPACT_INSTRUCTIONS);

  assert.match(COMPACT_INSTRUCTIONS, /compagnon is active in this session/);
  assert.doesNotMatch(COMPACT_INSTRUCTIONS, /pi-compagnon/);
  assert.match(COMPACT_INSTRUCTIONS, /pending learning decisions/i);
  assert.match(COMPACT_INSTRUCTIONS, /`## Pending decision`/);
  assert.match(COMPACT_INSTRUCTIONS, /durable record/i);
  assert.match(COMPACT_INSTRUCTIONS, /NOT an approval/i);
  assert.match(COMPACT_INSTRUCTIONS, /restarting or compacting is not approval/i);
  assert.match(COMPACT_INSTRUCTIONS, /no write budget is considered granted unless the user answered the checkpoint/i);
  assert.equal(isSyntheticCalled(), false);
});

test("Phase 1 no prompt hook; context stays best-effort with nothing to report, no synthetic", async () => {
  sandboxHome = tmp("compagnon-context-"); // empty ~/.compagnon, nothing to report
  try {
    const { ctx, hooks, isSyntheticCalled } = makeCtx(tmp("compagnon-context-project-"));
    await plugin.setup(ctx);

    assert.equal(hooks.has("prompt"), false); // the quiz report is delivered by context

    const system: Array<{ type: string; text: string }> = [];
    await assert.doesNotReject(async () => {
      await hooks.get("context")!({ sessionID: "s", system });
    });
    assert.equal(system.length, 0);
    assert.equal(isSyntheticCalled(), false);
  } finally {
    // sandboxHome is reset at the start of each test; no real HOME is touched.
  }
});
