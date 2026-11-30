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
let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-tools-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

// The first `compagnon_lesson create` auto-starts the dashboard server; keep
// the tests off real ports and browsers.
mock.module(path.resolve(import.meta.dirname, "../src/dashboard-server.ts"), () => ({
  createDashboard: () => {
    let current: string | null = null;
    return {
      start: async () => {
        current = "http://127.0.0.1:4747/";
        return current;
      },
      url: () => current,
      stop: () => {
        current = null;
      },
      owned: () => true,
      viewerActive: async () => false,
    };
  },
  openBrowser: () => true,
}));

const { default: plugin } = await import("../src/index.ts");
const { compagnonDir } = await import("../src/config.ts");
const { loadDeck } = await import("../src/deck.ts");
const {
  ANSWER_TOOL_NAME,
  ITEMS_TOOL_NAME,
  LEARNING_TOOLS_SYSTEM,
  LESSON_TOOL_NAME,
  registerLearningTools,
} = await import("../src/learning.ts");

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean;
  items?: JsonSchema;
  enum?: readonly unknown[];
  minItems?: number;
  maxItems?: number;
};

type ToolOutput = {
  content?: string | ReadonlyArray<{ type: string; text: string }>;
  metadata?: Record<string, unknown>;
  isError?: unknown;
  details?: unknown;
};

type RegisteredTool = {
  name: string;
  description: string;
  input: JsonSchema;
  execute: (input: unknown, context: { sessionID: string }) => Promise<ToolOutput>;
};

type RegisteredCommand = {
  name: string;
  execute: (input: unknown) => Promise<void>;
};

type HookCallback = (event: unknown) => unknown | Promise<unknown>;

/** Minimal Plugin.Context mock capturing tools, commands and session hooks. */
function makeCtx(directory: string) {
  const tools: RegisteredTool[] = [];
  const commands: RegisteredCommand[] = [];
  const hooks = new Map<string, HookCallback>();
  const prompts: Array<Record<string, unknown>> = [];

  const ctx = {
    location: { directory },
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
      prompt: async (input: Record<string, unknown>) => {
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

  return { ctx, tools, commands, hooks, prompts };
}

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withSandbox(fn: (project: string) => Promise<void>): Promise<void> {
  sandboxHome = tmp("compagnon-tools-home-");
  await fn(tmp("compagnon-tools-project-"));
}

function outputText(result: ToolOutput): string {
  if (typeof result.content === "string") return result.content;
  return (result.content ?? []).map((part) => part.text).join("");
}

function toolNamed(tools: RegisteredTool[], name: string): RegisteredTool {
  const tool = tools.find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} is registered`);
  return tool;
}

function compactSchema(schema: JsonSchema): JsonSchema {
  return { type: schema.type, required: schema.required, additionalProperties: schema.additionalProperties };
}

test("Phase 3 registers the three learning tools with strict object schemas", async () => {
  await withSandbox(async (project) => {
    const { ctx, tools } = makeCtx(project);
    await plugin.setup(ctx);

    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      ANSWER_TOOL_NAME,
      ITEMS_TOOL_NAME,
      LESSON_TOOL_NAME,
    ]);

    for (const tool of tools) {
      assert.equal(tool.input.type, "object");
      assert.equal(tool.input.additionalProperties, false);
      assert.ok(tool.description.length > 0);
      // Guidance lives once in the context hook, not in every tool description.
      assert.equal(tool.description.includes(LEARNING_TOOLS_SYSTEM), false, `${tool.name} guidance not duplicated`);
      for (const forbidden of ["promptGuidelines", "exposure", "executionMode", "label", "details"]) {
        assert.equal(forbidden in tool, false, `${tool.name} has no ${forbidden}`);
        assert.equal(forbidden in tool.input, false, `${tool.name}.input has no ${forbidden}`);
      }
    }

    const lesson = toolNamed(tools, LESSON_TOOL_NAME);
    const items = toolNamed(tools, ITEMS_TOOL_NAME);
    const answer = toolNamed(tools, ANSWER_TOOL_NAME);

    assert.deepEqual(compactSchema(lesson.input), {
      type: "object",
      required: ["action"],
      additionalProperties: false,
    });
    assert.deepEqual(Object.keys(lesson.input.properties ?? {}).sort(), [
      "action",
      "changes",
      "concepts",
      "critique",
      "goal",
      "lesson_id",
      "summary",
      "tags",
      "title",
    ]);
    assert.deepEqual(lesson.input.properties?.action?.enum, ["create", "complete"]);

    assert.deepEqual(compactSchema(items.input), {
      type: "object",
      required: ["lesson_id"],
      additionalProperties: false,
    });
    const quiz = items.input.properties?.quiz?.items;
    assert.ok(quiz);
    assert.deepEqual(quiz.required, ["question", "options", "answer_index"]);
    assert.equal(quiz.properties?.options?.minItems, 2);
    assert.equal(quiz.properties?.options?.maxItems, 4);
    assert.equal(quiz.properties?.answer_index?.type, "integer");
    assert.deepEqual(quiz.properties?.kind?.enum, ["predict", "check", "diff"]);
    assert.equal(items.input.properties?.flashcards?.maxItems, 100);
    assert.equal(items.input.properties?.notes?.maxItems, 50);

    assert.deepEqual(compactSchema(answer.input), {
      type: "object",
      required: undefined,
      additionalProperties: false,
    });
    assert.deepEqual(answer.input.properties?.grade?.enum, ["again", "hard", "good", "easy"]);
  });
});

test("Phase 3 tools run the real deck pipeline, coverage warning, metadata, no isError", async () => {
  await withSandbox(async (project) => {
    const { ctx, tools } = makeCtx(project);
    await plugin.setup(ctx);

    const lesson = toolNamed(tools, LESSON_TOOL_NAME);
    const items = toolNamed(tools, ITEMS_TOOL_NAME);
    const answer = toolNamed(tools, ANSWER_TOOL_NAME);
    const sessionID = "s1";

    const created = await lesson.execute(
      {
        action: "create",
        title: "React hooks",
        goal: "Understand useEffect",
        critique: "Effects run after paint",
        tags: ["react"],
      },
      { sessionID },
    );
    assert.equal(created.isError, undefined);
    assert.ok(Array.isArray(created.content));
    assert.equal(created.content[0]?.type, "text");
    assert.match(created.metadata?.lesson_id as string, /^lesson_/);
    assert.equal(created.metadata?.title, "React hooks");
    assert.equal(created.metadata?.project, path.basename(project));

    const lessonId = created.metadata?.lesson_id as string;
    let deck = loadDeck(compagnonDir());
    assert.equal(deck.lessons.length, 1);
    assert.equal(deck.lessons[0]?.status, "live");

    const added = await items.execute(
      {
        lesson_id: lessonId,
        summary: "Hooks start with state",
        notes: [{ title: "Effect", body: "Runs after render" }],
        flashcards: [{ front: "What is useEffect?", back: "A post-render effect hook.", tags: ["react"] }],
        quiz: [
          {
            question: "When does useEffect run?",
            options: ["Before render", "After paint", "Never"],
            answer_index: 1,
            explanation: "Effects run after the browser paints.",
            tags: ["react"],
            kind: "check",
          },
        ],
        changes: [{ file: "src/App.tsx", what: "Added effect", why: "Sync title" }],
      },
      { sessionID },
    );
    assert.equal(added.isError, undefined);
    assert.equal((added.metadata?.notes as number) ?? 0, 1);
    assert.equal((added.metadata?.flashcard_ids as string[]).length, 1);
    assert.equal((added.metadata?.quiz_ids as string[]).length, 1);
    const cardId = (added.metadata?.flashcard_ids as string[])[0]!;
    const quizId = (added.metadata?.quiz_ids as string[])[0]!;

    deck = loadDeck(compagnonDir());
    assert.equal(deck.lessons[0]?.notes.length, 1);
    assert.equal(deck.quizzes[0]?.id, quizId);
    assert.equal(deck.cards[0]?.id, cardId);

    const answered = await answer.execute({ quiz_id: quizId, chosen_index: 1 }, { sessionID });
    assert.equal(answered.isError, undefined);
    assert.match(outputText(answered), /^Correct\./);
    assert.equal(answered.metadata?.correct, true);
    assert.equal(answered.metadata?.correct_index, 1);

    const graded = await answer.execute({ card_id: cardId, grade: "good" }, { sessionID });
    assert.equal(graded.isError, undefined);
    assert.equal(graded.metadata?.card_id, cardId);
    assert.equal(typeof graded.metadata?.next_due, "string");

    const completed = await lesson.execute(
      {
        action: "complete",
        lesson_id: lessonId,
        summary: "Hooks lesson complete",
        changes: [{ file: "src/App.tsx", what: "Added effect", why: "Sync title" }],
        concepts: ["react", "closure"],
      },
      { sessionID },
    );
    assert.equal(completed.isError, undefined);
    assert.match(outputText(completed), /Coverage warning/);
    assert.match(outputText(completed), /closure/);
    assert.deepEqual(completed.metadata?.uncovered_concepts, ["closure"]);
    assert.deepEqual(completed.metadata?.score, { answered: 1, correctFirstTry: 1, total: 1 });
    assert.equal(completed.metadata?.cards, 1);

    deck = loadDeck(compagnonDir());
    assert.equal(deck.lessons[0]?.status, "done");
    assert.equal(deck.quizzes[0]?.attempts[0]?.source, "agent");
    assert.equal(deck.cards[0]?.reviews, 1);
  });
});

test("Phase 3 tools stay soft on unknown input and deck errors (no throw, no isError)", async () => {
  await withSandbox(async (project) => {
    const { ctx, tools } = makeCtx(project);
    await plugin.setup(ctx);

    const lesson = toolNamed(tools, LESSON_TOOL_NAME);
    const items = toolNamed(tools, ITEMS_TOOL_NAME);
    const answer = toolNamed(tools, ANSWER_TOOL_NAME);
    const context = { sessionID: "soft" };

    const unknownAction = await lesson.execute({ action: "wat" }, context);
    assert.match(outputText(unknownAction), /Unknown action/);
    assert.equal(unknownAction.isError, undefined);

    const missingTitle = await lesson.execute({ action: "create" }, context);
    assert.match(outputText(missingTitle), /title/);
    assert.equal(missingTitle.isError, undefined);

    const unknownLesson = await items.execute({ lesson_id: "lesson_missing" }, context);
    assert.match(outputText(unknownLesson), /Unknown lesson_id/);
    assert.equal(unknownLesson.isError, undefined);

    const unknownQuiz = await answer.execute({ quiz_id: "quiz_missing", chosen_index: 0 }, context);
    assert.match(outputText(unknownQuiz), /Unknown quiz_id/);
    assert.equal(unknownQuiz.isError, undefined);

    const nothing = await answer.execute({}, context);
    assert.match(outputText(nothing), /nothing to grade/i);

    const nullLesson = await lesson.execute(null, context);
    assert.match(outputText(nullLesson), /Unknown action/);
  });
});

test("Phase 3 tools accept an isDenied predicate: a builder child is a no-op", async () => {
  await withSandbox(async (project) => {
    const { ctx, tools } = makeCtx(project);
    await registerLearningTools(ctx.tool, () => false, project, (sid) => sid === "builder-child");
    const lesson = toolNamed(tools, LESSON_TOOL_NAME);

    const denied = await lesson.execute({ action: "create", title: "Nope" }, { sessionID: "builder-child" });
    assert.match(outputText(denied), /off/i);
    assert.equal(denied.metadata, undefined);
    assert.equal(loadDeck(compagnonDir()).lessons.length, 0);

    const allowed = await lesson.execute({ action: "create", title: "Yes" }, { sessionID: "parent" });
    assert.equal(allowed.metadata?.title, "Yes");
    assert.equal(loadDeck(compagnonDir()).lessons.length, 1);
  });
});

test("compagnon_answer grades both the quiz and the card when both are supplied", async () => {
  await withSandbox(async (project) => {
    const { ctx, tools } = makeCtx(project);
    await plugin.setup(ctx);
    const lesson = toolNamed(tools, LESSON_TOOL_NAME);
    const items = toolNamed(tools, ITEMS_TOOL_NAME);
    const answer = toolNamed(tools, ANSWER_TOOL_NAME);

    const created = await lesson.execute({ action: "create", title: "Both" }, { sessionID: "s1" });
    const lessonId = created.metadata?.lesson_id as string;
    const added = await items.execute(
      {
        lesson_id: lessonId,
        quiz: [{ question: "Q?", options: ["a", "b"], answer_index: 1, explanation: "because" }],
        flashcards: [{ front: "F?", back: "B." }],
      },
      { sessionID: "s1" },
    );
    const quizId = (added.metadata?.quiz_ids as string[])[0]!;
    const cardId = (added.metadata?.flashcard_ids as string[])[0]!;

    const both = await answer.execute(
      { quiz_id: quizId, chosen_index: 1, card_id: cardId, grade: "good" },
      { sessionID: "s1" },
    );
    const text = outputText(both);
    assert.match(text, /^Correct\./);
    assert.match(text, /Graded .* good;/);
    assert.equal(both.metadata?.quiz_id, quizId);
    assert.equal(both.metadata?.correct, true);
    assert.equal(both.metadata?.card_id, cardId);
    assert.equal(both.metadata?.grade, "good");

    const deck = loadDeck(compagnonDir());
    assert.equal(deck.quizzes[0]?.attempts.length, 1);
    assert.equal(deck.cards[0]?.reviews, 1);
  });
});

test("Phase 3 tools are no-ops for a session turned off, and off is not persisted", async () => {
  await withSandbox(async (project) => {
    const first = makeCtx(project);
    await plugin.setup(first.ctx);

    const lesson = toolNamed(first.tools, LESSON_TOOL_NAME);
    const created = await lesson.execute({ action: "create", title: "Before off" }, { sessionID: "s1" });
    assert.equal(created.isError, undefined);

    const off = first.commands.find((command) => command.name === "compagnon");
    assert.ok(off);
    await off.execute({ sessionID: "s1", prompt: { text: "off" }, delivery: "queue" });

    const deckBefore = JSON.stringify(loadDeck(compagnonDir()));
    const skipped = await lesson.execute({ action: "create", title: "While off" }, { sessionID: "s1" });
    assert.match(outputText(skipped), /off/i);
    assert.equal(skipped.metadata, undefined);
    assert.equal(JSON.stringify(loadDeck(compagnonDir())), deckBefore);
    assert.equal(loadDeck(compagnonDir()).lessons.length, 1);

    // A fresh setup has a fresh memory-only off set: the same session is on again.
    const second = makeCtx(project);
    await plugin.setup(second.ctx);
    const lessonAgain = toolNamed(second.tools, LESSON_TOOL_NAME);
    const resumed = await lessonAgain.execute({ action: "create", title: "New setup" }, { sessionID: "s1" });
    assert.equal(resumed.isError, undefined);
    assert.equal(loadDeck(compagnonDir()).lessons.length, 2);
  });
});

test("Phase 3 system guidance is pushed only for an active, non-off session", async () => {
  await withSandbox(async (project) => {
    const stateDir = path.join(project, ".compagnon");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "profile.md"), "# Ada\n\nLearning mode: active\n", "utf8");

    const { ctx, hooks, commands } = makeCtx(project);
    await plugin.setup(ctx);
    const context = hooks.get("context");
    assert.ok(context);

    const system: Array<{ type: string; text: string }> = [];
    await context({ sessionID: "s1", system });
    assert.ok(system.some((part) => part.text === LEARNING_TOOLS_SYSTEM));

    const off = commands.find((command) => command.name === "compagnon");
    assert.ok(off);
    await off.execute({ sessionID: "s1", prompt: { text: "off" }, delivery: "queue" });

    const offSystem: Array<{ type: string; text: string }> = [];
    await context({ sessionID: "s1", system: offSystem });
    assert.equal(offSystem.length, 0);

    await off.execute({ sessionID: "s1", prompt: { text: "on" }, delivery: "queue" });
    const onSystem: Array<{ type: string; text: string }> = [];
    await context({ sessionID: "s1", system: onSystem });
    assert.ok(onSystem.some((part) => part.text === LEARNING_TOOLS_SYSTEM));
  });
});
