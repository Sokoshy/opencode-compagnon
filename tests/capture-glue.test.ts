/**
 * Phase 5 — capture glue + mechanical build log.
 *
 * Covers the pure adapters (`canonicalCaptureTool`, `resultText`,
 * `extractPresentedQuizIds`), the per-session buffer, `flushSession`, the build
 * log, the due-card reminder, and the real plugin hooks/subscriptions
 * (`execute.after`, step.ended / execution.succeeded / idle).
 *
 * `node:os` is mocked before loading the plugin (Bun caches `os.homedir()`);
 * the real `~/.compagnon` is never touched.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin";

// @ts-expect-error Bun runtime provides bun:test; tsconfig includes node types only
const { mock } = await import("bun:test");

let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-capture-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

const {
  canonicalCaptureTool,
  createDueReminder,
  createTurnBuffer,
  dueReminder,
  extractPresentedQuizIds,
  flushSession,
  formatQuizReport,
  resultText,
} = await import("../src/capture-glue.ts");
const { BUILD_LOG_MAX, appendBuildLog, isRegularFileSync } = await import("../src/build-log.ts");
const { collectMutations } = await import("../src/capture.ts");
const {
  addItems,
  conceptsFilePath,
  createLesson,
  deckFilePath,
  loadDeck,
  saveDeck,
} = await import("../src/deck.ts");
const { compagnonDir } = await import("../src/config.ts");
const { createQuestionApproval } = await import("../src/question.ts");
const { default: plugin } = await import("../src/index.ts");

const NOW = 1_800_000_000_000;

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withSandbox(fn: (project: string) => Promise<void>): Promise<void> {
  sandboxHome = tmp("compagnon-capture-home-");
  return fn(tmp("compagnon-capture-project-"));
}

function configFile(): string {
  return path.join(sandboxHome, ".compagnon", "opencode", "config.json");
}

function writeConfig(patch: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(configFile()), { recursive: true });
  fs.writeFileSync(configFile(), JSON.stringify(patch), "utf8");
}

interface DeckFixture {
  dir: string;
  lessonId: string;
  quizIds: string[];
  cardIds: string[];
}

/** Global sandbox deck: one live lesson, three quizzes, two cards. */
function makeDeck(project: string, due = true): DeckFixture {
  const dir = compagnonDir();
  const lesson = createLesson(dir, { title: "Capture lesson", tags: ["concept"] }, project);
  addItems(dir, {
    lesson_id: lesson.id,
    flashcards: [
      { front: "front 1", back: "back 1", tags: ["concept"] },
      { front: "front 2", back: "back 2", tags: ["concept"] },
    ],
    quiz: [
      { question: "question 1", options: ["a", "b"], answer_index: 0, tags: ["concept"] },
      { question: "question 2", options: ["a", "b"], answer_index: 0, tags: ["concept"] },
      { question: "question 3", options: ["a", "b"], answer_index: 0, tags: ["concept"] },
    ],
  });
  const db = loadDeck(dir);
  const quizIds = ["quiz_alpha", "quiz_beta", "quiz_gamma"];
  db.quizzes.forEach((quiz, index) => {
    quiz.id = quizIds[index] as string;
  });
  const cardIds = ["card_one", "card_two"];
  db.cards.forEach((card, index) => {
    card.id = cardIds[index] as string;
    card.due = due ? Date.now() - 60_000 : Date.now() + 24 * 60 * 60 * 1000;
  });
  saveDeck(db, dir);
  return { dir, lessonId: lesson.id, quizIds, cardIds };
}

function makeProgress(project: string): string {
  const stateDir = path.join(project, ".compagnon");
  fs.mkdirSync(stateDir, { recursive: true });
  const progress = path.join(stateDir, "progress.md");
  fs.writeFileSync(progress, "# Progress\n\nLearner notes.\n", "utf8");
  return progress;
}

// ---------------------------------------------------------------------------
// Async event channels (mock `ctx.event.subscribe`)
// ---------------------------------------------------------------------------

interface EventChannel {
  readonly types: readonly string[];
  readonly signal?: AbortSignal;
  push(event: unknown): void;
  end(): void;
  readonly iterable: AsyncIterable<unknown>;
}

function makeChannel(types: readonly string[], signal?: AbortSignal): EventChannel {
  const queue: unknown[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  const notify = (): void => {
    const resume = wake;
    wake = undefined;
    resume?.();
  };
  const channel: EventChannel = {
    types,
    signal,
    push(event: unknown): void {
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

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

type ToolHook = (event: unknown) => unknown | Promise<unknown>;
type PromptPayload = { sessionID?: string; text?: string; delivery?: string };

function makeCtx(directory: string) {
  const commands: Array<{ name: string; execute: (input: unknown) => Promise<void> }> = [];
  const toolHooks = new Map<string, ToolHook[]>();
  const permissionHooks = new Map<string, ToolHook>();
  const channels: EventChannel[] = [];
  const prompts: PromptPayload[] = [];
  const syntheticCalls: Array<Record<string, unknown>> = [];
  const contextCalls: unknown[] = [];
  let contextMessages: unknown[] = [];
  let syntheticImpl: (input: Record<string, unknown>) => unknown = async () => ({ data: {} });

  const ctx = {
    location: { directory },
    permission: {
      hook: async (name: string, callback: ToolHook) => {
        permissionHooks.set(name, callback);
        return { dispose: async () => {} };
      },
    },
    tool: {
      hook: async (name: string, callback: ToolHook) => {
        const list = toolHooks.get(name) ?? [];
        list.push(callback);
        toolHooks.set(name, list);
        return { dispose: async () => {} };
      },
      transform: async () => ({ dispose: async () => {} }),
    },
    command: {
      transform: async (callback: (editor: { add: (command: { name: string; execute: (input: unknown) => Promise<void> }) => void }) => void) => {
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
      hook: async () => ({ dispose: async () => {} }),
      prompt: async (input: PromptPayload) => {
        prompts.push(input);
        return { data: {} };
      },
      context: async (input: unknown) => {
        contextCalls.push(input);
        return contextMessages;
      },
      synthetic: async (input: Record<string, unknown>) => {
        syntheticCalls.push(input);
        return syntheticImpl(input);
      },
    },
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
    assert.ok(command, "/compagnon is registered");
    await command.execute({ sessionID, prompt: { text }, delivery: "queue" });
  };

  const executeAfter = async (event: Record<string, unknown>): Promise<void> => {
    for (const callback of toolHooks.get("execute.after") ?? []) await callback(event);
  };

  const emit = async (event: { type: string; data?: Record<string, unknown> }): Promise<void> => {
    for (const channel of channels) if (channel.types.includes(event.type)) channel.push(event);
    await tick();
  };

  return {
    ctx,
    commands,
    prompts,
    channels,
    syntheticCalls,
    contextCalls,
    toolHooks,
    permissionHooks,
    run,
    executeAfter,
    emit,
    setMessages: (messages: unknown[]) => {
      contextMessages = messages;
    },
    setSynthetic: (impl: (input: Record<string, unknown>) => unknown) => {
      syntheticImpl = impl;
    },
  };
}

// ---------------------------------------------------------------------------
// Pure adapters
// ---------------------------------------------------------------------------

test("canonicalCaptureTool: patch → edit, writable tools kept, others unchanged", () => {
  assert.equal(canonicalCaptureTool("patch"), "edit");
  for (const tool of ["write", "edit", "replace", "replace_match", "insert", "copy", "move"]) {
    assert.equal(canonicalCaptureTool(tool), tool);
  }
  assert.equal(canonicalCaptureTool("shell"), "shell");
  assert.equal(canonicalCaptureTool("read"), "read");
  assert.equal(canonicalCaptureTool(undefined as unknown as string), "");
});

test("collectMutations with canonicalized write/edit/patch; shell ignored", () => {
  const mutations = collectMutations([
    { toolName: canonicalCaptureTool("write"), text: "Successfully wrote to a.ts" },
    { toolName: canonicalCaptureTool("edit"), text: "Successfully replaced 1 block(s) in b.ts." },
    { toolName: canonicalCaptureTool("patch"), text: "Successfully wrote to c.ts" },
    { toolName: canonicalCaptureTool("shell"), text: "Successfully wrote to d.ts" },
  ]);
  assert.deepEqual(
    mutations.map((mutation) => mutation.tool),
    ["write", "edit", "edit"],
  );
});

test("resultText: string, content string, text parts, output; bounded", () => {
  assert.equal(resultText("plain"), "plain");
  assert.equal(resultText({ content: "content" }), "content");
  assert.equal(
    resultText({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }),
    "ab",
  );
  assert.equal(resultText({ output: "output" }), "output");
  assert.equal(resultText(null), "");
  assert.equal(resultText(42), "");
  assert.equal(resultText({ content: [{ type: "tool", text: "ignored" }] }), "");
  assert.equal(resultText("x".repeat(9000)).length, 8192);
});

test("extractPresentedQuizIds: dedupe, assistant message filter, unknown shapes, bounds", () => {
  const messages = [
    { id: "m1", content: [{ type: "text", text: "quiz_alpha quiz_alpha" }] },
    { id: "m2", content: [{ type: "text", text: "quiz_beta" }] },
  ];
  assert.deepEqual(extractPresentedQuizIds(messages), ["quiz_alpha", "quiz_beta"]);
  assert.deepEqual(extractPresentedQuizIds(messages, "m1"), ["quiz_alpha"]);
  assert.deepEqual(extractPresentedQuizIds(messages, "missing"), [], "no correlation → no scan");
  assert.deepEqual(extractPresentedQuizIds(null), []);
  assert.deepEqual(extractPresentedQuizIds(42), []);
  assert.deepEqual(extractPresentedQuizIds({}), []);

  // depth bound: quiz hidden deeper than 6 object/array levels is ignored
  let deep: unknown = { text: "quiz_deep" };
  for (let i = 0; i < 10; i++) deep = { nested: deep };
  assert.deepEqual(extractPresentedQuizIds([deep]), []);

  // total string budget: the id after 1 MB is not scanned
  assert.deepEqual(extractPresentedQuizIds(["x".repeat(1_000_000) + "quiz_late"]), []);

  // only text fields: tool parts, results and metadata are never presentations
  const noisy = [
    {
      id: "m3",
      content: [
        { type: "text", text: "Here is your quiz: quiz_real" },
        { type: "tool", text: "I added quiz_toolresult" },
      ],
      result: { content: "I added quiz_result" },
      metadata: { output: "I added quiz_metadata" },
    },
  ];
  assert.deepEqual(extractPresentedQuizIds(noisy), ["quiz_real"]);
  assert.deepEqual(extractPresentedQuizIds(noisy, "missing"), []);

  // id count is bounded too
  const many = Array.from({ length: 100 }, (_, i) => `quiz_${String(i).padStart(2, "0")}`).join(" ");
  const ids = extractPresentedQuizIds([{ id: "m4", content: [{ type: "text", text: many }] }]);
  assert.equal(ids.length, 50);
  assert.equal(ids[0], "quiz_00");
  assert.equal(ids[49], "quiz_49");
});

test("formatQuizReport: missed rows and question length are bounded", () => {
  const long = "x".repeat(500);
  const rows = Array.from({ length: 30 }, (_, i) => ({
    question: `q${i} ${long}`,
    correct: false,
    chose: "",
    answer: "",
  }));
  const report = formatQuizReport(rows);
  assert.ok(report.length < 20 * 130 + 200, `report bounded, got ${report.length}`);
  assert.equal(report.includes(long), false, "each question is truncated");
  assert.ok(report.includes("(+10 more)"), "the overflow is counted, not printed");
});

test("createTurnBuffer: completed only, per session, off no-op, drain/clear", () => {
  const buffer = createTurnBuffer();
  buffer.record("s1", "patch", "completed", {
    content: [{ type: "text", text: "Successfully wrote to a.ts" }],
  });
  buffer.record("s1", "write", "error", { content: "Successfully wrote to bad.ts" });
  buffer.record("s2", "edit", "completed", { content: "Successfully replaced 1 block(s) in b.ts." });

  const s1 = buffer.drain("s1");
  assert.equal(s1.length, 1);
  assert.equal(s1[0]?.tool, "edit");
  assert.equal(s1[0]?.path, "a.ts");
  assert.deepEqual(buffer.drain("s1"), []);

  const s2 = buffer.drain("s2");
  assert.equal(s2.length, 1);
  assert.equal(s2[0]?.tool, "edit");

  const offBuffer = createTurnBuffer(() => true);
  offBuffer.record("s1", "write", "completed", { content: "Successfully wrote to off.ts" });
  assert.deepEqual(offBuffer.drain("s1"), []);

  buffer.record("s3", "write", "completed", { content: "Successfully wrote to c.ts" });
  buffer.clear();
  assert.deepEqual(buffer.drain("s3"), []);
});

test("createTurnBuffer: peek keeps the buffer, restore dedupes after a failed flush", () => {
  const buffer = createTurnBuffer();
  buffer.record("s1", "write", "completed", { content: "Successfully wrote to a.ts" });
  const peeked = buffer.peek("s1");
  assert.equal(peeked.length, 1);
  assert.equal(buffer.peek("s1").length, 1, "peek never drains");

  const drained = buffer.drain("s1");
  assert.deepEqual(buffer.peek("s1"), []);
  buffer.restore("s1", [...drained, { tool: "write", path: "a.ts", ok: true }]);
  assert.deepEqual(buffer.drain("s1"), [{ tool: "write", path: "a.ts", ok: true }], "restore dedupes");
  assert.deepEqual(buffer.peek("missing"), []);
  assert.doesNotThrow(() => buffer.restore("s2", null as unknown as []));
});

// ---------------------------------------------------------------------------
// Build log
// ---------------------------------------------------------------------------

test("build log: BUILD_LOG_MAX, regular-file guard, symlink refusal, missing no-throw", () => {
  assert.equal(BUILD_LOG_MAX, 30);
  const dir = tmp("compagnon-build-log-");
  const file = path.join(dir, "progress.md");
  fs.writeFileSync(file, "# Progress\n", "utf8");
  assert.equal(isRegularFileSync(file), true);
  assert.equal(isRegularFileSync(dir), false);
  assert.equal(isRegularFileSync(path.join(dir, "missing.md")), false);

  for (let i = 1; i <= 35; i++) appendBuildLog(file, `line ${i}`);
  const text = fs.readFileSync(file, "utf8");
  const bullets = text.split("\n").filter((line) => line.startsWith("- "));
  assert.equal(bullets.length, BUILD_LOG_MAX);
  assert.ok(bullets.includes("- line 35"));
  assert.ok(!bullets.includes("- line 5"));
  assert.match(text, /## Build log/);

  const outside = path.join(dir, "outside.md");
  fs.writeFileSync(outside, "# Outside\n", "utf8");
  const linked = path.join(dir, "linked.md");
  fs.symlinkSync(outside, linked);
  assert.equal(isRegularFileSync(linked), false);
  appendBuildLog(linked, "must not write");
  assert.equal(fs.readFileSync(outside, "utf8"), "# Outside\n");

  assert.doesNotThrow(() => appendBuildLog(path.join(dir, "absent.md"), "x"));
  assert.equal(fs.existsSync(path.join(dir, "absent.md")), false);
});

// ---------------------------------------------------------------------------
// flushSession
// ---------------------------------------------------------------------------

test("flushSession: activity, quiz seen, stepApprovedAt, concepts, build log; then newTurn", async () => {
  await withSandbox(async (project) => {
    const deck = makeDeck(project);
    const progress = makeProgress(project);
    const buffer = createTurnBuffer();
    buffer.record("s1", "patch", "completed", {
      content: [{ type: "text", text: "Successfully wrote to src/app.ts" }],
    });
    const approval = createQuestionApproval(() => false);
    assert.equal(approval.approveImplementationCheckpoint("s1", {}), true);
    assert.equal(approval.stepApprovedThisTurn, true);

    const result = flushSession("s1", {
      buffer,
      approval,
      cwd: project,
      presentedQuizIds: ["quiz_alpha"],
      now: NOW,
    });
    assert.ok(result);
    assert.equal(result?.recorded, 1);
    assert.deepEqual(result?.quizSeen, ["quiz_alpha"]);
    assert.equal(result?.lessonTouched, deck.lessonId);
    assert.equal(approval.stepApprovedThisTurn, false);

    const db = loadDeck(deck.dir);
    assert.equal(db.activity.filter((entry) => entry.kind === "mutation").length, 1);
    assert.equal(db.activity.find((entry) => entry.kind === "mutation")?.at, NOW);
    assert.equal(db.quizzes.find((quiz) => quiz.id === "quiz_alpha")?.seen, true);
    assert.equal(db.quizzes.find((quiz) => quiz.id === "quiz_beta")?.seen, undefined);
    assert.equal(db.lessons.find((lesson) => lesson.id === deck.lessonId)?.stepApprovedAt, NOW);
    assert.equal(fs.existsSync(conceptsFilePath(deck.dir)), true);

    const log = fs.readFileSync(progress, "utf8");
    assert.match(log, /## Build log/);
    assert.match(log, /build · 1 file\(s\): src\/app\.ts/);

    // empty buffer + no validation → no flush, no deck/concepts rewrite
    const deckBefore = fs.readFileSync(deckFilePath(deck.dir), "utf8");
    const conceptsBefore = fs.readFileSync(conceptsFilePath(deck.dir), "utf8");
    const again = flushSession("s1", {
      buffer,
      approval,
      cwd: project,
      presentedQuizIds: [],
      now: NOW + 1_000,
    });
    assert.equal(again, null);
    assert.equal(fs.readFileSync(deckFilePath(deck.dir), "utf8"), deckBefore);
    assert.equal(fs.readFileSync(conceptsFilePath(deck.dir), "utf8"), conceptsBefore);
  });
});

test("flushSession: off and malformed deps are no-ops; empty quiet turn creates nothing", async () => {
  await withSandbox(async (project) => {
    const dir = compagnonDir();
    const buffer = createTurnBuffer();
    buffer.record("s1", "write", "completed", { content: "Successfully wrote to a.ts" });
    const approval = createQuestionApproval(() => false);

    const offResult = flushSession("s1", {
      buffer,
      approval,
      cwd: project,
      isOff: () => true,
    });
    assert.equal(offResult, null);
    assert.equal(buffer.drain("s1").length, 1, "off must not drain the buffer");

    const quiet = flushSession("s2", {
      buffer: createTurnBuffer(),
      approval,
      cwd: project,
      presentedQuizIds: [],
    });
    assert.equal(quiet, null);
    assert.equal(fs.existsSync(deckFilePath(dir)), false);

    assert.doesNotThrow(() => flushSession("s3", {} as never));
  });
});

test("flushSession: a broken global deck never throws (learning never blocks)", async () => {
  await withSandbox(async (project) => {
    // A file where the global state directory should be: every deck write fails.
    fs.mkdirSync(path.dirname(compagnonDir()), { recursive: true });
    fs.writeFileSync(compagnonDir(), "not a directory", "utf8");
    const buffer = createTurnBuffer();
    buffer.record("s1", "write", "completed", { content: "Successfully wrote to src/a.ts" });
    const approval = createQuestionApproval(() => false);

    await assert.doesNotReject(async () => {
      flushSession("s1", { buffer, approval, cwd: project, now: NOW });
    });
  });
});

test("flushSession: a failed save keeps the buffer and the turn flags for a retry", async () => {
  await withSandbox(async (project) => {
    const progress = makeProgress(project);
    const before = fs.readFileSync(progress, "utf8");
    const dir = compagnonDir();
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, "not a directory", "utf8");

    const buffer = createTurnBuffer();
    buffer.record("s1", "write", "completed", { content: "Successfully wrote to src/app.ts" });
    let newTurns = 0;
    const approval = {
      stepApprovedThisTurn: true,
      newTurn(): void {
        newTurns += 1;
        this.stepApprovedThisTurn = false;
      },
    };

    const failed = flushSession("s1", { buffer, approval, cwd: project, now: NOW });
    assert.equal(failed?.recorded, 0);
    assert.equal(failed?.ok, false, "the flush reports the failed save");
    assert.equal(newTurns, 0, "a failed flush does not consume the turn");
    assert.equal(approval.stepApprovedThisTurn, true, "the approval stays pending");
    assert.deepEqual(buffer.peek("s1").map((mutation) => mutation.path), ["src/app.ts"], "mutations kept");
    assert.equal(fs.readFileSync(progress, "utf8"), before, "no build log before the deck is safe");

    fs.rmSync(dir, { force: true });
    const retried = flushSession("s1", { buffer, approval, cwd: project, now: NOW });
    assert.equal(retried?.recorded, 1);
    assert.equal(newTurns, 1);
    assert.equal(approval.stepApprovedThisTurn, false);
    assert.deepEqual(buffer.peek("s1"), [], "the retry drained the buffer");
    assert.equal(loadDeck(dir).activity.filter((entry) => entry.kind === "mutation").length, 1);
    assert.match(fs.readFileSync(progress, "utf8"), /build · 1 file\(s\): src\/app\.ts/);
  });
});

test("flushSession: approval only stamps the live lesson of cwd's project", async () => {
  await withSandbox(async (project) => {
    const dir = compagnonDir();
    const mine = createLesson(dir, { title: "Mine" }, project);
    const other = createLesson(dir, { title: "Other" }, "/tmp/compagnon-other-project");
    let newTurns = 0;
    const approval = {
      stepApprovedThisTurn: true,
      newTurn(): void {
        newTurns += 1;
        this.stepApprovedThisTurn = false;
      },
    };
    const result = flushSession("s1", {
      buffer: createTurnBuffer(),
      approval,
      cwd: project,
      now: NOW,
    });
    assert.ok(result);
    assert.equal(result?.lessonTouched, mine.id);
    const db = loadDeck(dir);
    assert.equal(db.lessons.find((lesson) => lesson.id === mine.id)?.stepApprovedAt, NOW);
    assert.equal(db.lessons.find((lesson) => lesson.id === other.id)?.stepApprovedAt, undefined);
    assert.equal(newTurns, 1);
  });
});

// ---------------------------------------------------------------------------
// Due reminder
// ---------------------------------------------------------------------------

test("dueReminder: one synthetic per session, resume false, only after success", async () => {
  await withSandbox(async (project) => {
    makeDeck(project, true);
    const calls: Array<Record<string, unknown>> = [];
    const deps = {
      isOff: () => false,
      config: { mode: "sidecar" },
      ctx: {
        session: {
          synthetic: async (input: Record<string, unknown>) => {
            calls.push(input);
            return { data: {} };
          },
        },
      },
    };
    const remind = createDueReminder();
    assert.equal(await remind("s1", deps), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.sessionID, "s1");
    assert.equal(calls[0]?.description, "compagnon-due-reminder");
    assert.equal(calls[0]?.resume, false);
    assert.match(String(calls[0]?.text), /^2 cards due in the dashboard \(Review\)\.$/);

    assert.equal(await remind("s1", deps), false);
    assert.equal(calls.length, 1);
    assert.equal(await remind("s2", deps), true);
    assert.equal(calls.length, 2);

    // standalone wrapper shares state for the same deps object
    assert.equal(await dueReminder("s3", deps), true);
    assert.equal(await dueReminder("s3", deps), false);
  });
});

test("dueReminder: off, mode off, no due card and synthetic failure", async () => {
  await withSandbox(async (project) => {
    const deck = makeDeck(project, true);
    const calls: Array<Record<string, unknown>> = [];
    let fail = true;
    const deps = {
      isOff: () => false,
      config: { mode: "sidecar" },
      ctx: {
        session: {
          synthetic: async (input: Record<string, unknown>) => {
            calls.push(input);
            if (fail) throw new Error("synthetic refused");
            return { data: {} };
          },
        },
      },
    };
    const remind = createDueReminder();
    assert.equal(await remind("s1", { ...deps, isOff: () => true }), false);
    assert.equal(calls.length, 0);
    assert.equal(await remind("s2", { ...deps, config: { mode: "off" } }), false);
    assert.equal(calls.length, 0);

    // synthetic failure is not marked as reminded; a later success retries
    assert.equal(await remind("s3", deps), false);
    assert.equal(calls.length, 1);
    fail = false;
    assert.equal(await remind("s3", deps), true);
    assert.equal(calls.length, 2);

    // no due card → no synthetic
    const db = loadDeck(deck.dir);
    for (const card of db.cards) card.due = NOW + 24 * 60 * 60 * 1000;
    saveDeck(db, deck.dir);
    assert.equal(await remind("s4", deps), false);
    assert.equal(calls.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Real plugin wiring
// ---------------------------------------------------------------------------

test("execute.after: write/edit/patch buffered; error, off and other sessions filtered", async () => {
  await withSandbox(async (project) => {
    const { ctx, executeAfter, emit, run } = makeCtx(project);
    await plugin.setup(ctx);

    await executeAfter({
      tool: "write",
      sessionID: "s1",
      status: "completed",
      result: { content: [{ type: "text", text: "Successfully wrote to src/a.ts" }] },
    });
    await executeAfter({
      tool: "patch",
      sessionID: "s1",
      status: "completed",
      result: { output: "Successfully wrote to src/c.ts" },
    });
    await executeAfter({
      tool: "edit",
      sessionID: "s1",
      status: "error",
      error: { message: "boom" },
    });
    await executeAfter({
      tool: "edit",
      sessionID: "s2",
      status: "completed",
      result: { content: "Successfully replaced 1 block(s) in src/b.ts." },
    });
    await emit({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    let db = loadDeck(compagnonDir());
    assert.equal(db.activity.filter((entry) => entry.kind === "mutation").length, 2);

    await emit({ type: "session.execution.succeeded", data: { sessionID: "s2" } });
    db = loadDeck(compagnonDir());
    assert.equal(db.activity.filter((entry) => entry.kind === "mutation").length, 3);

    await run("s1", "off");
    await executeAfter({
      tool: "patch",
      sessionID: "s1",
      status: "completed",
      result: { content: "Successfully wrote to src/off.ts" },
    });

    // a second event for the drained/off session never counts twice or records off writes
    await emit({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    db = loadDeck(compagnonDir());
    assert.equal(db.activity.filter((entry) => entry.kind === "mutation").length, 3);
  });
});

test("step.ended: presented ids from the assistant message only, then no double count", async () => {
  await withSandbox(async (project) => {
    makeDeck(project);
    const { ctx, executeAfter, emit, setMessages, contextCalls } = makeCtx(project);
    await plugin.setup(ctx);
    setMessages([
      { id: "m1", content: [{ type: "text", text: "quiz_alpha quiz_alpha" }] },
      { id: "m2", content: [{ type: "text", text: "quiz_beta" }] },
    ]);
    await executeAfter({
      tool: "write",
      sessionID: "s1",
      status: "completed",
      result: { content: "Successfully wrote to src/a.ts" },
    });

    await emit({
      type: "session.step.ended",
      data: { sessionID: "s1", assistantMessageID: "m1", finish: "stop" },
    });
    assert.equal(contextCalls.length, 1);
    let db = loadDeck(compagnonDir());
    assert.equal(db.quizzes.find((quiz) => quiz.id === "quiz_alpha")?.seen, true);
    assert.equal(db.quizzes.find((quiz) => quiz.id === "quiz_beta")?.seen, undefined);
    assert.equal(db.quizzes.find((quiz) => quiz.id === "quiz_gamma")?.seen, undefined);
    assert.equal(db.activity.filter((entry) => entry.kind === "mutation").length, 1);

    await emit({ type: "session.execution.succeeded", data: { sessionID: "s1" } });
    db = loadDeck(compagnonDir());
    assert.equal(db.activity.filter((entry) => entry.kind === "mutation").length, 1);
  });
});

test("session.idle: one due reminder per session; off and mode off stay silent", async () => {
  await withSandbox(async (project) => {
    makeDeck(project, true);
    const { ctx, emit, run, syntheticCalls } = makeCtx(project);
    await plugin.setup(ctx);

    await emit({ type: "session.idle", data: { sessionID: "s1" } });
    assert.equal(syntheticCalls.length, 1);
    assert.equal(syntheticCalls[0]?.description, "compagnon-due-reminder");
    assert.equal(syntheticCalls[0]?.resume, false);
    await emit({ type: "session.idle", data: { sessionID: "s1" } });
    assert.equal(syntheticCalls.length, 1);

    await run("s2", "off");
    await emit({ type: "session.idle", data: { sessionID: "s2" } });
    assert.equal(syntheticCalls.length, 1);
  });
});

test("session.idle: residual buffer is flushed before the reminder", async () => {
  await withSandbox(async (project) => {
    makeDeck(project, false);
    const { ctx, executeAfter, emit } = makeCtx(project);
    await plugin.setup(ctx);
    await executeAfter({
      tool: "write",
      sessionID: "s1",
      status: "completed",
      result: { content: "Successfully wrote to src/idle.ts" },
    });

    await emit({ type: "session.idle", data: { sessionID: "s1" } });
    const db = loadDeck(compagnonDir());
    assert.equal(db.activity.filter((entry) => entry.kind === "mutation").length, 1);
  });
});

test("session.idle: mode off and no due card produce no synthetic", async () => {
  await withSandbox(async (project) => {
    makeDeck(project, true);
    writeConfig({ mode: "off" });
    const { ctx, emit, syntheticCalls } = makeCtx(project);
    await plugin.setup(ctx);
    await emit({ type: "session.idle", data: { sessionID: "s1" } });
    assert.equal(syntheticCalls.length, 0);
  });

  await withSandbox(async (project) => {
    makeDeck(project, false);
    const { ctx, emit, syntheticCalls } = makeCtx(project);
    await plugin.setup(ctx);
    await emit({ type: "session.idle", data: { sessionID: "s1" } });
    assert.equal(syntheticCalls.length, 0);
  });
});

test("cleanup aborts Phase 5 subscriptions and the Phase 2 form stream", async () => {
  await withSandbox(async (project) => {
    const { ctx, channels } = makeCtx(project);
    const cleanup = await plugin.setup(ctx);
    assert.ok(channels.length >= 3);
    assert.equal(typeof cleanup, "function");
    if (typeof cleanup === "function") await cleanup();
    assert.equal(channels.every((channel) => channel.signal?.aborted === true), true);
  });
});
