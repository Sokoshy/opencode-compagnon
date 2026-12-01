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
let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-command-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

// Phase 7: never bind a real port / launch a browser from command tests.
let dashboardStartCalls = 0;
let dashboardOpenCalls = 0;
mock.module(path.resolve(import.meta.dirname, "../src/dashboard-server.ts"), () => ({
  createDashboard: () => {
    let current: string | null = null;
    return {
      start: async () => {
        dashboardStartCalls += 1;
        current = "http://127.0.0.1:4747/";
        return current;
      },
      url: () => current,
      stop: () => {
        current = null;
      },
      viewerActive: async () => false,
    };
  },
  openBrowser: () => {
    dashboardOpenCalls += 1;
    return true;
  },
}));

const { default: plugin } = await import("../src/index.ts");
const { LESSON_TOOL_NAME } = await import("../src/learning.ts");

type RegisteredCommand = {
  name: string;
  description?: string;
  execute: (input: unknown) => Promise<void>;
};

type RegisteredTool = {
  name: string;
  execute: (input: unknown, context: { sessionID: string }) => Promise<{
    content?: string | ReadonlyArray<{ type: string; text: string }>;
    metadata?: Record<string, unknown>;
  }>;
};

type PromptPayload = {
  sessionID?: string;
  text?: string;
  files?: unknown;
  agents?: unknown;
  skills?: Array<{ id: string }>;
  delivery?: string;
};

type HookCallback = (event: { sessionID: string; system: Array<{ type: string; text: string }> }) => unknown;

/** Minimal Plugin.Context mock capturing commands, tools, hooks and prompts. */
function makeCtx(directory: string) {
  const commands: RegisteredCommand[] = [];
  const tools: RegisteredTool[] = [];
  const hooks = new Map<string, HookCallback>();
  const prompts: PromptPayload[] = [];

  const ctx = {
    location: { directory },
    model: {
      get: (providerID: string, modelID: string) =>
        providerID === "mistral" && modelID === "mistral-large-4"
          ? { id: modelID, providerID, variants: ["low", "medium", "high"] }
          : undefined,
    },
    permission: {
      hook: async () => ({ dispose: async () => {} }),
    },
    tool: {
      hook: async () => ({ dispose: async () => {} }),
      transform: async (callback: (editor: { add: (tool: RegisteredTool) => void }) => void) => {
        callback({ add: (tool) => tools.push(tool) });
        return { dispose: async () => {} };
      },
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
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
      prompt: async (input: PromptPayload) => {
        prompts.push(input);
        return { data: {} };
      },
      synthetic: async () => {
        throw new Error("ctx.session.synthetic must not be used");
      },
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {},
      }),
    },
  } as unknown as Plugin.Context;

  let uiAccessed = false;
  Object.defineProperty(ctx, "ui", {
    get() {
      uiAccessed = true;
      return { notify: async () => {} };
    },
  });

  return { ctx, commands, tools, hooks, prompts, uiAccessed: () => uiAccessed };
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withSandbox(fn: (project: string) => Promise<void>): Promise<void> {
  sandboxHome = tmp("compagnon-command-home-");
  await fn(tmp("compagnon-command-project-"));
}

function outputText(result: { content?: string | ReadonlyArray<{ type: string; text: string }> }): string {
  if (typeof result.content === "string") return result.content;
  return (result.content ?? []).map((part) => part.text).join("");
}

function commandNamed(commands: RegisteredCommand[]): RegisteredCommand {
  const command = commands.find((candidate) => candidate.name === "compagnon");
  assert.ok(command, "/compagnon is always registered");
  return command;
}

async function run(command: RegisteredCommand, sessionID: string, text: string): Promise<void> {
  await command.execute({ sessionID, prompt: { text }, delivery: "queue" });
}

test("/compagnon learn prompts with text, compagnon skill, preserved attachments", async () => {
  await withSandbox(async (project) => {
    const { ctx, commands, prompts } = makeCtx(project);
    await plugin.setup(ctx);

    const command = commandNamed(commands);
    const files = [{ uri: "file:///tmp/spec.md" }];
    const agents = [{ name: "build" }];
    await command.execute({
      sessionID: "s1",
      prompt: { text: "learn hooks", files, agents, skills: [{ id: "other" }] },
      delivery: "queue",
    });

    assert.equal(prompts.length, 1);
    const payload = prompts[0]!;
    assert.equal(payload.sessionID, "s1");
    assert.equal(payload.text, "hooks");
    assert.equal(payload.delivery, "queue");
    assert.equal(payload.files, files);
    assert.equal(payload.agents, agents);
    assert.deepEqual(payload.skills?.map((skill) => skill.id), ["other", "compagnon"]);

    await command.execute({
      sessionID: "s1",
      prompt: { text: "learn more", skills: [{ id: "compagnon" }] },
      delivery: "queue",
    });
    assert.deepEqual(prompts[1]?.skills?.map((skill) => skill.id), ["compagnon"]);
  });
});

test("/compagnon status reports gate/state/pending and session off; off/on are memory-only", async () => {
  await withSandbox(async (project) => {
    const stateDir = path.join(project, ".compagnon");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "profile.md"), "# Ada\n\nLearning mode: active\n", "utf8");
    fs.writeFileSync(path.join(stateDir, "progress.md"), "## Pending decision\n\nPick one.\n", "utf8");

    const { ctx, commands, tools, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const command = commandNamed(commands);

    await run(command, "s1", "status");
    assert.equal(prompts.length, 1);
    assert.match(prompts[0]?.text ?? "", /active/);
    assert.match(prompts[0]?.text ?? "", /pending decision/);
    assert.match(prompts[0]?.text ?? "", /gate/i);
    assert.match(prompts[0]?.text ?? "", /budget/i);
    assert.ok((prompts[0]?.text ?? "").includes(stateDir));

    await run(command, "s1", "off");
    assert.equal(prompts.length, 1); // off never prompts

    await run(command, "s1", "status");
    assert.equal(prompts.length, 2); // status responds off
    assert.match(prompts.at(-1)?.text ?? "", /session off/i);
    assert.match(prompts.at(-1)?.text ?? "", /gate/i);
    assert.match(prompts.at(-1)?.text ?? "", /mode/i);

    const lesson = tools.find((tool) => tool.name === LESSON_TOOL_NAME);
    assert.ok(lesson);
    const skipped = await lesson.execute({ action: "create", title: "While off" }, { sessionID: "s1" });
    assert.match(outputText(skipped), /off/i);

    await run(command, "s1", "on");
    const startsBeforeLesson = dashboardStartCalls;
    const created = await lesson.execute({ action: "create", title: "Back on" }, { sessionID: "s1" });
    assert.match(outputText(created), /Lesson ready/);
    assert.deepEqual(created.metadata?.title, "Back on");
    assert.equal(dashboardStartCalls, startsBeforeLesson + 1, "first lesson silently starts the server");
    assert.match(String(created.metadata?.dashboard ?? ""), /^http:\/\/127\.0\.0\.1:4747\//);
  });
});

test("/compagnon gate and ship are per session; other sessions stay untouched", async () => {
  await withSandbox(async (project) => {
    const { ctx, commands, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const command = commandNamed(commands);

    await run(command, "A", "gate on");
    await run(command, "A", "ship 5 urgent");
    assert.match(prompts.at(-1)?.text ?? "", /open for 5 minute\(s\)/);
    await run(command, "A", "status");
    assert.match(prompts.at(-1)?.text ?? "", /gate on/);
    assert.match(prompts.at(-1)?.text ?? "", /budget 0\/10/);
    assert.match(prompts.at(-1)?.text ?? "", /ship 5 min \(urgent\)/);

    await run(command, "B", "status");
    assert.match(prompts.at(-1)?.text ?? "", /gate off/);
    assert.match(prompts.at(-1)?.text ?? "", /budget 0\/10/);
    assert.match(prompts.at(-1)?.text ?? "", /ship none/);

    // Effective duration: 0/absent → 10, above the cap → 1440.
    await run(command, "B", "ship 0 zero");
    assert.match(prompts.at(-1)?.text ?? "", /open for 10 minute\(s\)/);
    await run(command, "B", "ship 9999 huge");
    assert.match(prompts.at(-1)?.text ?? "", /open for 1440 minute\(s\)/);

    // Off clears this session's gate only.
    await run(command, "A", "off");
    await run(command, "A", "status");
    assert.match(prompts.at(-1)?.text ?? "", /gate off/);
    await run(command, "B", "status");
    assert.match(prompts.at(-1)?.text ?? "", /ship 1440 min/);
  });
});

test("/compagnon model sets, validates and inherits the builder model", async () => {
  await withSandbox(async (project) => {
    const { ctx, commands, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const command = commandNamed(commands);

    await run(command, "s1", "model mistral/mistral-large-4#high");
    assert.match(prompts.at(-1)?.text ?? "", /builder mistral\/mistral-large-4#high/);

    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /builder model mistral\/mistral-large-4#high/);

    await run(command, "s1", "model mistral/missing");
    assert.match(prompts.at(-1)?.text ?? "", /not available/);

    await run(command, "s1", "model mistral/mistral-large-4#nope");
    assert.match(prompts.at(-1)?.text ?? "", /unknown variant/);

    await run(command, "s1", "model invalid");
    assert.match(prompts.at(-1)?.text ?? "", /invalid reference/);

    await run(command, "s1", "model");
    assert.match(prompts.at(-1)?.text ?? "", /usage/);

    await run(command, "s1", "model inherit");
    assert.match(prompts.at(-1)?.text ?? "", /inherits the parent/);

    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /builder model parent/);
  });
});

test("/compagnon level/mode report a failed save and restore the old config", async () => {
  await withSandbox(async (project) => {
    const { ctx, commands, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    // Make `~/.compagnon` a file so the atomic save cannot create its directory.
    fs.writeFileSync(path.join(sandboxHome, ".compagnon"), "not a directory", "utf8");

    const command = commandNamed(commands);
    await run(command, "s1", "level 4");
    assert.match(prompts.at(-1)?.text ?? "", /not saved/);
    assert.doesNotMatch(prompts.at(-1)?.text ?? "", /level 4/);

    await run(command, "s1", "mode light");
    assert.match(prompts.at(-1)?.text ?? "", /not saved/);

    await run(command, "s1", "model mistral/mistral-large-4");
    assert.match(prompts.at(-1)?.text ?? "", /not saved/);

    await run(command, "s1", "status");
    const status = prompts.at(-1)?.text ?? "";
    assert.match(status, /mode sidecar/);
    assert.match(status, /level 1/);
    assert.match(status, /gate off/); // saving the dial never touches the gate
  });
});

test("/compagnon stays registered off; dashboard/status work, learning commands are no-ops off", async () => {
  await withSandbox(async (project) => {
    const { ctx, commands, prompts, uiAccessed } = makeCtx(project);
    await plugin.setup(ctx);
    const startsAtSetup = dashboardStartCalls; // no dashboard start at setup

    const command = commandNamed(commands);
    await run(command, "s1", "off");
    assert.equal(commands.filter((candidate) => candidate.name === "compagnon").length, 1);
    assert.equal(dashboardStartCalls, startsAtSetup);

    // Off is total: learning/settings commands are silent no-ops.
    for (const text of [
      "learn",
      "gate on",
      "level 3",
      "mode light",
      "ship",
      "pause",
      "resume",
      "reset",
      "",
    ]) {
      await assert.doesNotReject(run(command, "s1", text));
    }
    assert.equal(prompts.length, 0);

    // Dashboard remains available while the session is off. `on` starts the
    // server but never opens a browser; `open` is the only browser path.
    await run(command, "s1", "dashboard on");
    assert.equal(dashboardStartCalls, startsAtSetup + 1);
    assert.equal(dashboardOpenCalls, 0);
    assert.equal(prompts.length, 1);
    assert.match(prompts.at(-1)?.text ?? "", /Dashboard: http:\/\/127\.0\.0\.1:4747\//);

    await run(command, "s1", "dashboard open");
    assert.equal(dashboardOpenCalls, 1);
    assert.equal(prompts.length, 2);
    assert.match(prompts.at(-1)?.text ?? "", /Dashboard opened: http:\/\/127\.0\.0\.1:4747\//);

    await run(command, "s1", "dashboard off");
    assert.equal(prompts.length, 3);
    assert.match(prompts.at(-1)?.text ?? "", /dashboard: stopped/i);

    await run(command, "s1", "dashboard");
    assert.equal(prompts.length, 4);
    assert.match(prompts.at(-1)?.text ?? "", /dashboard: usage/i);

    // `on` restores settings commands.
    await run(command, "s1", "on");
    for (const text of ["gate on", "level 3", "mode light", "ship"]) {
      await assert.doesNotReject(run(command, "s1", text));
    }
    assert.equal(prompts.length, 8);

    await assert.doesNotReject(command.execute({}));
    await assert.doesNotReject(
      command.execute({ sessionID: "s1", prompt: { text: "learn" }, delivery: "queue" }),
    );
    assert.equal(uiAccessed(), false);
  });
});

test("/compagnon worktree sets auto|on|off, validates, restores on failed save, shows in status, no-op off", async () => {
  await withSandbox(async (project) => {
    const { ctx, commands, prompts } = makeCtx(project);
    await plugin.setup(ctx);
    const command = commandNamed(commands);

    // No-op while the session is off (like level/mode/model): no prompt at all.
    await run(command, "s1", "off");
    const promptsWhileOff = prompts.length;
    await run(command, "s1", "worktree on");
    assert.equal(prompts.length, promptsWhileOff);
    await run(command, "s1", "on");

    await run(command, "s1", "worktree on");
    assert.match(prompts.at(-1)?.text ?? "", /^compagnon worktree: on\.$/);

    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /builder model parent, worktree on/);

    await run(command, "s1", "worktree off");
    assert.match(prompts.at(-1)?.text ?? "", /^compagnon worktree: off\.$/);
    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /worktree off/);

    await run(command, "s1", "worktree auto");
    assert.match(prompts.at(-1)?.text ?? "", /^compagnon worktree: auto\.$/);
    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /worktree auto \(off\)/);

    // `auto` follows the learner profile: active → on, paused → off.
    const stateDir = path.join(project, ".compagnon");
    fs.mkdirSync(stateDir, { recursive: true });
    const profile = path.join(stateDir, "profile.md");
    fs.writeFileSync(profile, "Learning mode: active\n", "utf8");
    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /worktree auto \(on\)/);
    fs.writeFileSync(profile, "Learning mode: paused\n", "utf8");
    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /worktree auto \(off\)/);

    // Only auto|on|off are accepted.
    await run(command, "s1", "worktree maybe");
    assert.match(prompts.at(-1)?.text ?? "", /compagnon worktree: usage/);
    await run(command, "s1", "worktree");
    assert.match(prompts.at(-1)?.text ?? "", /compagnon worktree: usage/);

    // The value is persisted in the sandbox config file.
    const saved = JSON.parse(
      fs.readFileSync(path.join(sandboxHome, ".compagnon", "opencode", "config.json"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(saved.builderWorktree, "auto");

    // Failed save: old value restored, "not saved." reported.
    const dir = path.join(sandboxHome, ".compagnon");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.writeFileSync(dir, "not a directory\n");
    await run(command, "s1", "worktree on");
    assert.match(prompts.at(-1)?.text ?? "", /^compagnon worktree: not saved\.$/);
    await run(command, "s1", "status");
    assert.match(prompts.at(-1)?.text ?? "", /worktree auto \(off\)/);
  });
});
