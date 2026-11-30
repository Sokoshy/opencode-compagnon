/**
 * Phase 8 — total memory-only off/on.
 *
 * Covers every silenced path (prompt/context/compaction, question/capture,
 * forms, tools, gate, builder, due reminder), the two commands that stay alive
 * (`status`, `dashboard`), builder cancellation, session deletion, disk
 * integrity, and reload reset.
 */

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin";

// @ts-expect-error Bun runtime provides bun:test; tsconfig includes node types only
const { mock } = await import("bun:test");

let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-off-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

let dashboardStarts = 0;
mock.module(path.resolve(import.meta.dirname, "../src/dashboard-server.ts"), () => ({
  createDashboard: () => {
    let current: string | null = null;
    return {
      start: async () => {
        dashboardStarts += 1;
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
  openBrowser: () => true,
}));

const { default: plugin } = await import("../src/index.ts");
const { LESSON_TOOL_NAME } = await import("../src/learning.ts");
const { IMPLEMENT_THIS_STEP } = await import("../src/question.ts");
const { compagnonDir } = await import("../src/config.ts");
const { createLesson, addItems, loadDeck, saveDeck } = await import("../src/deck.ts");

const NOW = Date.now();

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withSandbox(fn: (project: string) => Promise<void>): Promise<void> {
  sandboxHome = tmp("compagnon-off-home-");
  return fn(tmp("compagnon-off-project-"));
}

function makeProgress(project: string): void {
  const stateDir = path.join(project, ".compagnon");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "profile.md"), "# Ada\n\nLearning mode: active\n", "utf8");
  fs.writeFileSync(path.join(stateDir, "progress.md"), "# Progress\n\nnotes\n", "utf8");
}

function makeDeck(project: string): { dir: string; quizId: string; lessonId: string } {
  const dir = compagnonDir();
  const lesson = createLesson(dir, { title: "Off lesson", tags: ["concept"] }, project);
  addItems(dir, {
    lesson_id: lesson.id,
    flashcards: [{ front: "front", back: "back", tags: ["concept"] }],
    quiz: [{ question: "question", options: ["a", "b"], answer_index: 0, tags: ["concept"] }],
  });
  const db = loadDeck(dir);
  const quiz = db.quizzes[0]!;
  quiz.attempts = [{ at: NOW, chosen: 0, correct: true, source: "dashboard", reported: false }];
  db.cards[0]!.due = Date.now() - 60_000;
  saveDeck(db, dir);
  return { dir, quizId: quiz.id, lessonId: lesson.id };
}

function snapshot(dir: string): string {
  try {
    const out: string[] = [];
    const walk = (root: string, rel: string): void => {
      for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(root, entry.name);
        const child = path.join(rel, entry.name);
        if (entry.isDirectory()) {
          walk(full, child);
          continue;
        }
        if (!entry.isFile()) continue;
        const st = fs.lstatSync(full);
        const data = fs.readFileSync(full);
        out.push(`${child}:${st.mtimeMs}:${data.length}:${crypto.createHash("sha256").update(data).digest("hex")}`);
      }
    };
    walk(dir, "");
    return out.join("\n");
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// Plugin mock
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

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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

function makeCtx(directory: string, options: { holdChildPrompt?: boolean } = {}) {
  const commands: Array<{ name: string; execute: (input: any) => Promise<void> }> = [];
  const tools: Array<{ name: string; execute: (input: any, context: any) => Promise<any> }> = [];
  const toolHooks = new Map<string, Array<(event: any) => unknown>>();
  const sessionHooks = new Map<string, (event: any) => unknown>();
  const channels: Channel[] = [];
  const prompts: any[] = [];
  const synthetics: any[] = [];
  const interrupts: any[] = [];
  const removals: any[] = [];
  const creates: any[] = [];
  let permissionHook: ((event: any) => unknown) | undefined;
  const agent: any = { permissions: [] };
  const childGate = deferred<void>();

  const session: any = {
    hook: async (name: string, callback: (event: any) => unknown) => {
      sessionHooks.set(name, callback);
      return { dispose: async () => {} };
    },
    prompt: async (input: any) => {
      prompts.push(input);
      if (options.holdChildPrompt && input.sessionID === "builder-child") return childGate.promise;
      return { data: {} };
    },
    context: async () => [{ content: [{ type: "text", text: "builder output" }] }],
    synthetic: async (input: any) => {
      synthetics.push(input);
      return { data: {} };
    },
    get: async (input: any) => ({ id: input.sessionID, model: { id: "m", providerID: "p" } }),
    create: async (input: any) => {
      creates.push(input);
      return { id: "builder-child" };
    },
    switchAgent: async () => undefined,
    switchModel: async () => undefined,
    wait: async () => undefined,
    remove: async (input: any) => {
      removals.push(input);
    },
    interrupt: async (input: any) => {
      interrupts.push(input);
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
      transform: async (callback: (editor: { add: (tool: any) => void }) => void) => {
        callback({ add: (tool) => tools.push(tool) });
        return { dispose: async () => {} };
      },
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
    vcs: { diff: async () => ({ data: [] }) },
    event: {
      subscribe: (options: { types?: readonly string[]; signal?: AbortSignal }) => {
        const channel = makeChannel(options?.types ?? [], options?.signal);
        channels.push(channel);
        return channel.iterable;
      },
    },
  } as unknown as Plugin.Context;

  const run = async (sessionID: string, text: string): Promise<void> => {
    const command = commands.find((candidate) => candidate.name === "compagnon");
    assert.ok(command);
    await command.execute({ sessionID, prompt: { text }, delivery: "queue" });
  };
  const executeAfter = async (event: any): Promise<void> => {
    for (const callback of toolHooks.get("execute.after") ?? []) await callback(event);
  };
  const emit = async (event: {
    type: string;
    data?: Record<string, unknown>;
    location?: { directory: string };
  }): Promise<void> => {
    for (const channel of channels) if (channel.types.includes(event.type)) channel.push(event);
    await tick();
  };
  return {
    ctx,
    commands,
    tools,
    prompts,
    synthetics,
    interrupts,
    removals,
    creates,
    toolHooks,
    sessionHooks,
    getPermissionHook: () => permissionHook,
    run,
    executeAfter,
    emit,
    resolveChild: () => childGate.resolve(),
  };
}

function questionApproval(sessionID: string, id = "call-1") {
  return {
    tool: "question",
    sessionID,
    id,
    status: "completed",
    input: { questions: [{ question: "Implement the step" }] },
    result: { output: "Implement this step" },
  };
}

function questionFormCreated(
  sessionID: string,
  formId: string,
  toolId?: string,
  kind = "question",
) {
  return {
    type: "form.created",
    data: {
      form: {
        id: formId,
        sessionID,
        title: "Implementation checkpoint",
        metadata: { kind, ...(toolId !== undefined ? { tool: { id: toolId } } : {}) },
        fields: [{ key: "answer", type: "string", description: "Choose an option" }],
      },
    },
  };
}

function formReplied(sessionID: string, formId: string, answer: unknown = { answer: IMPLEMENT_THIS_STEP }) {
  return { type: "form.replied", data: { id: formId, sessionID, answer } };
}

function toolText(result: { content?: unknown }): string {
  if (typeof result.content === "string") return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .map((part) => (part && typeof part === "object" && typeof (part as any).text === "string" ? (part as any).text : ""))
      .join("");
  }
  return "";
}

// ---------------------------------------------------------------------------
// Off is total
// ---------------------------------------------------------------------------

test("off silences prompt/context/compaction/tools/gate/builder/capture/due; disk and reload stay clean", async () => {
  await withSandbox(async (project) => {
    makeProgress(project);
    const deck = makeDeck(project);
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    await mockCtx.run("s1", "gate on"); // gate armed before off
    const globalBefore = snapshot(compagnonDir());
    const projectBefore = snapshot(path.join(project, ".compagnon"));
    const beforeOff = mockCtx.prompts.length;

    await mockCtx.run("s1", "off");
    assert.equal(mockCtx.prompts.length, beforeOff); // off is silent
    assert.equal(mockCtx.commands.filter((command) => command.name === "compagnon").length, 1);

    // context: no report, no restoration, no takeUnreported
    let system: Array<{ type: string; text: string }> = [];
    await mockCtx.sessionHooks.get("context")?.({ sessionID: "s1", system });
    assert.equal(system.length, 0);
    assert.equal(loadDeck(deck.dir).quizzes[0]?.attempts[0]?.reported, false);
    system = [];
    await mockCtx.sessionHooks.get("compaction")?.({ sessionID: "s1", system });
    assert.equal(system.length, 0);

    // learning tool: off text, no deck write
    const lesson = mockCtx.tools.find((tool) => tool.name === LESSON_TOOL_NAME);
    assert.ok(lesson);
    const skipped = await lesson.execute({ action: "create", title: "While off" }, { sessionID: "s1" });
    assert.match(toolText(skipped), /off/i);

    // permission: gate is armed but off bypasses it without changing the effect
    const permission = mockCtx.getPermissionHook();
    assert.ok(permission);
    const permissionEvent: any = {
      sessionID: "s1",
      action: "edit",
      resources: [],
      metadata: { path: path.join(project, "src", "a.ts") },
      effect: "ask",
      message: "keep",
    };
    await permission!(permissionEvent);
    assert.equal(permissionEvent.effect, "ask");
    assert.equal(permissionEvent.message, "keep");

    // question execute.after and form.replied: no approval, no builder
    await mockCtx.executeAfter(questionApproval("s1", "call-off"));
    await mockCtx.emit({
      type: "form.replied",
      data: { id: "form-off", sessionID: "s1", answer: { q: "Implement this step" } },
    });
    assert.equal(mockCtx.creates.length, 0);
    assert.equal(mockCtx.synthetics.length, 0);

    // turn flush and idle due reminder: no deck activity, no synthetic
    await mockCtx.emit({ type: "session.step.ended", data: { sessionID: "s1", assistantMessageID: "m1" } });
    await mockCtx.emit({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    await mockCtx.emit({ type: "session.idle", data: { sessionID: "s1" } });
    assert.equal(
      loadDeck(deck.dir).activity.filter((entry) => entry.kind === "mutation").length,
      0,
    );
    assert.equal(mockCtx.synthetics.length, 0);

    // status stays alive and reports off + gate + mode + dashboard
    await mockCtx.run("s1", "status");
    const status = mockCtx.prompts.at(-1)?.text ?? "";
    assert.match(status, /session off/i);
    assert.match(status, /gate/i);
    assert.match(status, /mode/i);
    assert.match(status, /dashboard/i);

    // dashboard on/off stays alive while off (fake lifecycle)
    const startsBefore = dashboardStarts;
    await mockCtx.run("s1", "dashboard on");
    assert.equal(dashboardStarts, startsBefore + 1);
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /Dashboard: http/);
    await mockCtx.run("s1", "status");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /session off/i);
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /dashboard active at http/);
    await mockCtx.run("s1", "dashboard off");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /stopped/i);

    // learning/settings commands are silent no-ops off
    const promptCount = mockCtx.prompts.length;
    for (const text of ["learn", "gate off", "gate on", "level 3", "mode light", "ship", "pause", "resume", "reset"]) {
      await mockCtx.run("s1", text);
    }
    assert.equal(mockCtx.prompts.length, promptCount);

    // idempotent off
    await mockCtx.run("s1", "off");
    assert.equal(mockCtx.prompts.length, promptCount);

    // disk untouched by the whole off period
    assert.equal(snapshot(compagnonDir()), globalBefore);
    assert.equal(snapshot(path.join(project, ".compagnon")), projectBefore);

    // on restores (still without a prompt)
    await mockCtx.run("s1", "on");
    assert.equal(mockCtx.prompts.length, promptCount);
    assert.equal(snapshot(compagnonDir()), globalBefore);
    assert.equal(snapshot(path.join(project, ".compagnon")), projectBefore);

    system = [];
    await mockCtx.sessionHooks.get("context")?.({ sessionID: "s1", system });
    assert.equal(system.length, 4); // report + Phase 1/2/3
    assert.match(system[0]!.text, /Dashboard quiz report/);
    assert.equal(loadDeck(deck.dir).quizzes[0]?.attempts[0]?.reported, true);
    system = [];
    await mockCtx.sessionHooks.get("context")?.({ sessionID: "s1", system });
    assert.equal(system.length, 3); // report delivered once
    system = [];
    await mockCtx.sessionHooks.get("compaction")?.({ sessionID: "s1", system });
    assert.equal(system.length, 1);

    const normalPermission: any = { ...permissionEvent, effect: "ask", message: undefined };
    await permission!(normalPermission);
    assert.equal(normalPermission.effect, "ask", "off cleared the session's gate");
    await mockCtx.run("s1", "gate on");
    const armedPermission: any = { ...permissionEvent, effect: "ask", message: undefined };
    await permission!(armedPermission);
    assert.equal(armedPermission.effect, "deny");

    // tools resume on
    const created = await lesson.execute({ action: "create", title: "Back on" }, { sessionID: "s1" });
    assert.match(toolText(created), /Lesson ready/);

    // off -> on -> off remains safe
    await assert.doesNotReject(async () => {
      await mockCtx.run("s1", "off");
      await mockCtx.run("s1", "on");
      await mockCtx.run("s1", "off");
    });
  });
});

// ---------------------------------------------------------------------------
// Builder cancellation and restoration
// ---------------------------------------------------------------------------

test("off cancels an active builder without a report; on lets a new builder start", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project, { holdChildPrompt: true });
    await plugin.setup(mockCtx.ctx);

    await mockCtx.executeAfter(questionApproval("s1", "call-active"));
    await waitFor(() => mockCtx.prompts.some((prompt) => prompt.sessionID === "builder-child"), "child prompt");
    assert.equal(mockCtx.creates.length, 1);

    await mockCtx.run("s1", "off");
    assert.equal(mockCtx.interrupts.some((call) => call.sessionID === "builder-child"), true);
    assert.equal(mockCtx.removals.some((call) => call.sessionID === "builder-child"), true);
    assert.equal(mockCtx.synthetics.length, 0);

    mockCtx.resolveChild();
    await tick();
    assert.equal(mockCtx.synthetics.length, 0, "cancelled builder never reports");

    // A fresh on + approval starts a new builder.
    const fresh = makeCtx(project);
    await plugin.setup(fresh.ctx);
    await fresh.executeAfter(questionApproval("s1", "call-fresh"));
    await waitFor(() => fresh.synthetics.some((report) => report.description === "compagnon-builder-report"), "report");
    assert.equal(fresh.creates.length, 1);
  });
});

test("off before approval never launches the builder", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);
    await mockCtx.run("s1", "off");
    await mockCtx.executeAfter(questionApproval("s1", "call-off-builder"));
    await tick();
    assert.equal(mockCtx.creates.length, 0);
    assert.equal(mockCtx.synthetics.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Session deletion and reload
// ---------------------------------------------------------------------------

test("session.deleted clears off; another session is never affected", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    await mockCtx.run("s1", "off");
    await mockCtx.emit({ type: "session.deleted", data: { sessionID: "s1" } });

    await mockCtx.run("s1", "status");
    assert.doesNotMatch(mockCtx.prompts.at(-1)?.text ?? "", /session off/i);

    await mockCtx.run("s2", "off");
    await mockCtx.run("s1", "status");
    assert.doesNotMatch(mockCtx.prompts.at(-1)?.text ?? "", /session off/i);
    await mockCtx.run("s2", "status");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /session off/i);
  });
});

test("reload/reset: a new setup starts with no off session", async () => {
  await withSandbox(async (project) => {
    const first = makeCtx(project);
    const cleanup = await plugin.setup(first.ctx);
    await first.run("s1", "off");
    await first.run("s1", "status");
    assert.match(first.prompts.at(-1)?.text ?? "", /session off/i);
    if (typeof cleanup === "function") await cleanup();

    const second = makeCtx(project);
    await plugin.setup(second.ctx);
    await second.run("s1", "status");
    assert.doesNotMatch(second.prompts.at(-1)?.text ?? "", /session off/i);
  });
});

// ---------------------------------------------------------------------------
// Per-session gate/approval, form.created tracking, location filtering
// ---------------------------------------------------------------------------

test("form.created: non-question replies never approve; exact question replies and cancellation behave", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    // A permission form is not a question form: its reply proves nothing.
    await mockCtx.emit(questionFormCreated("s1", "f-permission", "call-permission", "permission"));
    await mockCtx.emit(formReplied("s1", "f-permission", { foo: IMPLEMENT_THIS_STEP }));
    await tick();
    assert.equal(mockCtx.creates.length, 0);
    assert.equal(mockCtx.synthetics.length, 0);

    // A tracked question form + exact reply approves once.
    await mockCtx.emit(questionFormCreated("s1", "f-question", "call-question"));
    await mockCtx.emit(formReplied("s1", "f-question"));
    await waitFor(
      () => mockCtx.synthetics.some((report) => report.description === "compagnon-builder-report"),
      "question form builder report",
    );
    assert.equal(mockCtx.creates.length, 1);
    assert.match(
      mockCtx.prompts.find((prompt) => prompt.sessionID === "builder-child")?.text ?? "",
      /Implementation checkpoint/,
    );

    // Cancelled forms are simply forgotten: a later reply cannot approve.
    await mockCtx.emit(questionFormCreated("s1", "f-cancelled", "call-cancelled"));
    await mockCtx.emit({ type: "form.cancelled", data: { id: "f-cancelled", sessionID: "s1" } });
    await mockCtx.emit(formReplied("s1", "f-cancelled"));
    await tick();
    assert.equal(mockCtx.creates.length, 1);
  });
});

test("form.replied + execute.after with the same tool id approve once (both orders)", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    await mockCtx.emit(questionFormCreated("s1", "f-both", "call-both"));
    await mockCtx.emit(formReplied("s1", "f-both"));
    await mockCtx.executeAfter(questionApproval("s1", "call-both"));
    await waitFor(
      () => mockCtx.synthetics.some((report) => report.description === "compagnon-builder-report"),
      "first builder report",
    );
    assert.equal(mockCtx.creates.length, 1);

    await mockCtx.emit(questionFormCreated("s2", "f-both-2", "call-both-2"));
    await mockCtx.executeAfter(questionApproval("s2", "call-both-2"));
    await mockCtx.emit(formReplied("s2", "f-both-2"));
    await waitFor(
      () =>
        mockCtx.synthetics.filter((report) => report.description === "compagnon-builder-report").length >= 2,
      "second builder report",
    );
    assert.equal(mockCtx.creates.length, 2, "exactly one builder per approved response");
    assert.equal(
      mockCtx.prompts.some(
        (prompt) => prompt.sessionID === "builder-child" && /Implement the step/.test(prompt.text ?? ""),
      ),
      true,
      "native questions[0].question feeds lastQuestions",
    );
  });
});

test("approval in A is not credited or consumed by B's flush", async () => {
  await withSandbox(async (project) => {
    makeProgress(project);
    const deck = makeDeck(project);
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    await mockCtx.executeAfter(questionApproval("A", "call-a"));
    await waitFor(
      () => mockCtx.synthetics.some((report) => report.description === "compagnon-builder-report"),
      "A builder report",
    );

    // B has its own mutation to flush; A's pending approval must stay untouched.
    await mockCtx.executeAfter({
      tool: "write",
      sessionID: "B",
      id: "write-b",
      status: "completed",
      input: {},
      result: { content: "Successfully wrote to src/b.ts" },
    });
    await mockCtx.emit({ type: "session.execution.succeeded", data: { sessionID: "B" } });
    const lessonAfterB = loadDeck(deck.dir).lessons.find((lesson) => lesson.id === deck.lessonId);
    assert.equal(lessonAfterB?.stepApprovedAt, undefined, "B's flush consumes only B's flags");

    await mockCtx.emit({ type: "session.execution.succeeded", data: { sessionID: "A" } });
    const lessonAfterA = loadDeck(deck.dir).lessons.find((lesson) => lesson.id === deck.lessonId);
    assert.equal(typeof lessonAfterA?.stepApprovedAt, "number", "A's own flush credits A");
  });
});

test("events from another project never flush, remind, approve or clean up", async () => {
  await withSandbox(async (project) => {
    const deck = makeDeck(project);
    const other = tmp("compagnon-other-project-");
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    // Another project's question form and reply never approve or launch a builder.
    await mockCtx.emit({ ...questionFormCreated("s1", "f-other", "call-other"), location: { directory: other } });
    await mockCtx.emit({ ...formReplied("s1", "f-other"), location: { directory: other } });
    await tick();
    assert.equal(mockCtx.creates.length, 0);
    assert.equal(mockCtx.synthetics.length, 0);

    // Another project's turn/idle events neither drain the buffer nor remind.
    await mockCtx.executeAfter({
      tool: "write",
      sessionID: "s1",
      id: "write-other",
      status: "completed",
      input: {},
      result: { content: "Successfully wrote to src/a.ts" },
    });
    await mockCtx.emit({
      type: "session.execution.succeeded",
      data: { sessionID: "s1" },
      location: { directory: other },
    });
    await mockCtx.emit({ type: "session.idle", data: { sessionID: "s1" }, location: { directory: other } });
    assert.equal(
      loadDeck(deck.dir).activity.filter((entry) => entry.kind === "mutation").length,
      0,
    );
    assert.equal(mockCtx.synthetics.length, 0);

    // The same mutation flushes (and the same due card reminds) in this project.
    await mockCtx.emit({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    assert.equal(
      loadDeck(deck.dir).activity.filter((entry) => entry.kind === "mutation").length,
      1,
    );
    await mockCtx.emit({ type: "session.idle", data: { sessionID: "s1" } });
    assert.equal(mockCtx.synthetics.length, 1);
    assert.match(mockCtx.synthetics[0]?.text ?? "", /card.*due/);

    // Another project's deletion never clears this session's off state.
    await mockCtx.run("s1", "off");
    await mockCtx.emit({
      type: "session.deleted",
      data: { sessionID: "s1" },
      location: { directory: other },
    });
    await mockCtx.run("s1", "status");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /session off/i);
    await mockCtx.emit({ type: "session.deleted", data: { sessionID: "s1" } });
    await mockCtx.run("s1", "status");
    assert.doesNotMatch(mockCtx.prompts.at(-1)?.text ?? "", /session off/i);
  });
});

test("gate is per session: Arming A never denies B", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);
    await mockCtx.run("A", "gate on");

    const permission = mockCtx.getPermissionHook();
    assert.ok(permission);
    const eventFor = (sessionID: string) => ({
      sessionID,
      action: "edit",
      resources: [],
      metadata: { path: path.join(project, "src", "a.ts") },
      effect: "ask",
      message: "keep",
    });
    const b = eventFor("B");
    await permission!(b);
    assert.equal(b.effect, "ask");
    assert.equal(b.message, "keep");

    const a = eventFor("A");
    await permission!(a);
    assert.equal(a.effect, "deny");
  });
});

test("off forgets tracked question forms; a later reply cannot approve after on", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    await mockCtx.emit(questionFormCreated("s1", "f-off", "call-off-form"));
    await mockCtx.run("s1", "off");
    await mockCtx.run("s1", "on");
    await mockCtx.emit(formReplied("s1", "f-off"));
    await tick();
    assert.equal(mockCtx.creates.length, 0);
    assert.equal(mockCtx.synthetics.length, 0);
  });
});
