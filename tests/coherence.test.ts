/**
 * Final coherence: dashboard quiz report, pause/resume, reset confirmation.
 * No new phase; no real dashboard port.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin";

// @ts-expect-error Bun runtime provides bun:test; tsconfig includes node types only
const { mock } = await import("bun:test");

let sandboxHome = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-coherence-home-"));
mock.module("node:os", () => ({
  ...os,
  homedir: () => sandboxHome,
  default: { ...os, homedir: () => sandboxHome },
}));

mock.module(path.resolve(import.meta.dirname, "../src/dashboard-server.ts"), () => ({
  createDashboard: () => {
    let current: string | null = null;
    return {
      start: async () => (current = "http://127.0.0.1:4747/"),
      url: () => current,
      stop: () => {
        current = null;
      },
      viewerActive: async () => false,
    };
  },
  openBrowser: () => true,
}));

const { formatQuizReport } = await import("../src/capture-glue.ts");
const { setLearningModeLine } = await import("../src/profile.ts");
const { default: plugin } = await import("../src/index.ts");
const { compagnonDir, learnerProfilePath } = await import("../src/config.ts");
const { addItems, createLesson, loadDeck, saveDeck } = await import("../src/deck.ts");

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withSandbox(fn: (project: string) => Promise<void>): Promise<void> {
  sandboxHome = tmp("compagnon-coherence-home-");
  return fn(tmp("compagnon-coherence-project-"));
}

function writeProfile(project: string, mode: "active" | "paused"): string {
  const state = path.join(project, ".compagnon");
  fs.mkdirSync(state, { recursive: true });
  const profile = path.join(state, "profile.md");
  fs.writeFileSync(profile, `# Learner\n\nLearning mode: ${mode}\n`, "utf8");
  return profile;
}

function makeDeck(project: string): { dir: string; quizId: string } {
  const dir = compagnonDir();
  const lesson = createLesson(dir, { title: "Report lesson", tags: ["concept"] }, project);
  addItems(dir, {
    lesson_id: lesson.id,
    quiz: [{ question: "What is 2+2?", options: ["4", "5"], answer_index: 0, tags: ["concept"] }],
  });
  const db = loadDeck(dir);
  const quiz = db.quizzes[0]!;
  quiz.attempts = [{ at: Date.now(), chosen: 0, correct: true, source: "dashboard", reported: false }];
  saveDeck(db, dir);
  return { dir, quizId: quiz.id };
}

function profileLine(profile: string): string {
  return fs.readFileSync(profile, "utf8");
}

function makeCtx(directory: string) {
  const commands: Array<{ name: string; execute: (input: any) => Promise<void> }> = [];
  const hooks = new Map<string, (event: any) => unknown>();
  const prompts: any[] = [];
  const synthetics: any[] = [];
  let uiAccessed = false;
  const ctx = {
    location: { directory },
    agent: {
      transform: async (callback: (editor: any) => void) => {
        callback({ update: (_id: string, update: (value: any) => void) => update({ permissions: [] }), get: () => ({}) });
        return { dispose: async () => {} };
      },
    },
    permission: { hook: async () => ({ dispose: async () => {} }) },
    tool: {
      hook: async () => ({ dispose: async () => {} }),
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
    session: {
      hook: async (name: string, callback: (event: any) => unknown) => {
        hooks.set(name, callback);
        return { dispose: async () => {} };
      },
      prompt: async (input: any) => {
        prompts.push(input);
        return { data: {} };
      },
      synthetic: async (input: any) => {
        synthetics.push(input);
        return { data: {} };
      },
      context: async () => [],
    },
    vcs: { diff: async () => ({ data: [] }) },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {},
      }),
    },
  } as unknown as Plugin.Context;
  Object.defineProperty(ctx, "ui", {
    get() {
      uiAccessed = true;
      return { notify: async () => {} };
    },
  });
  const run = async (sessionID: string, text: string): Promise<void> => {
    const command = commands.find((candidate) => candidate.name === "compagnon");
    assert.ok(command);
    await command.execute({ sessionID, prompt: { text }, delivery: "queue" });
  };
  return { ctx, commands, hooks, prompts, synthetics, run, uiAccessed: () => uiAccessed };
}

// ---------------------------------------------------------------------------
// Dashboard quiz report
// ---------------------------------------------------------------------------

test("formatQuizReport: exact pi wording, singular/plural and missed", () => {
  assert.equal(
    formatQuizReport([
      { question: "q1", correct: true, chose: "", answer: "" },
      { question: "q2", correct: false, chose: "", answer: "" },
    ]),
    'Dashboard quiz report (2 answers: 1 correct). Missed: "q2" → clarify each in ONE phrase.',
  );
  assert.equal(
    formatQuizReport([{ question: "q1", correct: true, chose: "", answer: "" }]),
    "Dashboard quiz report (1 answer: 1 correct).",
  );
  assert.equal(
    formatQuizReport([{ question: "q1", correct: false, chose: "", answer: "" }]),
    'Dashboard quiz report (1 answer: 0 correct). Missed: "q1" → clarify each in ONE phrase.',
  );
});

test("context takes unreported once and pushes the report even when the profile is inactive", async () => {
  await withSandbox(async (project) => {
    const deck = makeDeck(project);
    writeProfile(project, "paused");
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    assert.equal(mockCtx.hooks.has("prompt"), false); // no prompt hook anymore

    const system: Array<{ type: string; text: string }> = [];
    await mockCtx.hooks.get("context")?.({ sessionID: "s1", system });
    assert.equal(system.length, 1, "report arrives even with an inactive profile");
    assert.match(system[0]!.text, /Dashboard quiz report \(1 answer: 1 correct\)\./);
    assert.equal(loadDeck(deck.dir).quizzes[0]?.attempts[0]?.reported, true);

    const second: Array<{ type: string; text: string }> = [];
    await mockCtx.hooks.get("context")?.({ sessionID: "s1", system: second });
    assert.equal(second.length, 0, "report is delivered only once");
    assert.equal(mockCtx.synthetics.length, 0, "quiz report never uses synthetic");
  });
});

test("off never takes unreported answers and never delivers their report", async () => {
  await withSandbox(async (project) => {
    const deck = makeDeck(project);
    writeProfile(project, "paused");
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);
    await mockCtx.run("s1", "off");

    const system: Array<{ type: string; text: string }> = [];
    await mockCtx.hooks.get("context")?.({ sessionID: "s1", system });
    assert.equal(system.length, 0);
    assert.equal(loadDeck(deck.dir).quizzes[0]?.attempts[0]?.reported, false);
  });
});

// ---------------------------------------------------------------------------
// pause / resume
// ---------------------------------------------------------------------------

test("setLearningModeLine: replace, insert at line 3, symlink/missing refused", () => {
  const dir = tmp("compagnon-profile-");
  const file = path.join(dir, "profile.md");
  fs.writeFileSync(file, "# Learner\n\nLearning mode: active\nBody\n", "utf8");
  assert.equal(setLearningModeLine(file, "paused"), true);
  assert.match(fs.readFileSync(file, "utf8"), /^Learning mode: paused$/m);

  const insert = path.join(dir, "insert.md");
  fs.writeFileSync(insert, "# Learner\nbody\n", "utf8");
  assert.equal(setLearningModeLine(insert, "paused"), true);
  assert.equal(fs.readFileSync(insert, "utf8").split("\n")[3], "Learning mode: paused");

  const outside = path.join(dir, "outside.md");
  fs.writeFileSync(outside, "Learning mode: active\n", "utf8");
  const link = path.join(dir, "link.md");
  fs.symlinkSync(outside, link);
  assert.equal(setLearningModeLine(link, "paused"), false);
  assert.equal(fs.readFileSync(outside, "utf8"), "Learning mode: active\n");
  assert.equal(setLearningModeLine(path.join(dir, "missing.md"), "paused"), false);
});

test("pause/resume update profile.md, resume synthesizes re-presentation, gate/config untouched", async () => {
  await withSandbox(async (project) => {
    const profile = writeProfile(project, "active");
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    await mockCtx.run("s1", "status");
    const baseline = mockCtx.prompts.at(-1)?.text ?? "";

    await mockCtx.run("s1", "pause");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /Learning mode: paused/);
    assert.match(profileLine(profile), /^Learning mode: paused$/m);
    assert.equal(mockCtx.synthetics.length, 0);

    await mockCtx.run("s1", "resume");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /Learning mode: active/);
    assert.match(profileLine(profile), /^Learning mode: active$/m);
    assert.equal(mockCtx.synthetics.length, 1);
    assert.equal(mockCtx.synthetics[0]?.description, "compagnon-resume");
    assert.match(mockCtx.synthetics[0]?.text ?? "", /pausing or resuming is not approval/);

    await mockCtx.run("s1", "status");
    const after = mockCtx.prompts.at(-1)?.text ?? "";
    for (const marker of [/gate off/, /budget 0\/10/, /mode sidecar/, /level 1/]) {
      assert.match(baseline, marker);
      assert.match(after, marker);
    }
    assert.equal(fs.existsSync(path.join(sandboxHome, ".compagnon", "opencode", "config.json")), false);
  });
});

test("pause/resume without a profile and while off are safe no-ops", async () => {
  await withSandbox(async (project) => {
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);
    await mockCtx.run("s1", "pause");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /No learner profile/);
    await mockCtx.run("s1", "resume");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /No learner profile/);
    assert.equal(mockCtx.synthetics.length, 0);
  });

  await withSandbox(async (project) => {
    const profile = writeProfile(project, "active");
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);
    await mockCtx.run("s1", "off");
    const count = mockCtx.prompts.length;
    await mockCtx.run("s1", "pause");
    await mockCtx.run("s1", "resume");
    assert.equal(mockCtx.prompts.length, count);
    assert.equal(mockCtx.synthetics.length, 0);
    assert.match(profileLine(profile), /^Learning mode: active$/m);
  });
});

// ---------------------------------------------------------------------------
// reset (text confirmation)
// ---------------------------------------------------------------------------

function writeNotes(project: string): string {
  const state = path.join(project, ".compagnon");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "profile.md"), "# Learner\n\nLearning mode: active\n", "utf8");
  fs.writeFileSync(path.join(state, "progress.md"), "# Progress\n\nold decision\n", "utf8");
  fs.writeFileSync(path.join(state, "project-map.md"), "# Map\n\nold map\n", "utf8");
  return state;
}

function notesContent(state: string): string {
  return ["profile.md", "progress.md", "project-map.md"]
    .filter((name) => fs.existsSync(path.join(state, name)))
    .map((name) => `${name}:${fs.readFileSync(path.join(state, name), "utf8")}`)
    .join("\n");
}

test("reset: preview touches nothing, fingerprint resets + backs up, stale refuses", async () => {
  await withSandbox(async (project) => {
    const state = writeNotes(project);
    fs.mkdirSync(path.dirname(learnerProfilePath()), { recursive: true });
    fs.writeFileSync(learnerProfilePath(), "Experience: Advanced\n", "utf8");
    const before = notesContent(state);
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);

    await mockCtx.run("s1", "reset");
    const preview = mockCtx.prompts.at(-1)?.text ?? "";
    assert.match(preview, /^Reset preview: profile\.md, progress\.md, project-map\.md\. Nothing was touched\./);
    const match = preview.match(/\/compagnon reset ([0-9a-f]{64})/);
    assert.ok(match);
    assert.equal(notesContent(state), before);

    await mockCtx.run("s1", `reset ${match![1]}`);
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /Learning notes reset\. Backup:/);
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /Global learner profile \(learner\.md\) is untouched/);
    assert.equal(fs.readFileSync(learnerProfilePath(), "utf8"), "Experience: Advanced\n");
    assert.match(fs.readFileSync(path.join(state, "profile.md"), "utf8"), /Learning mode: active/);
    assert.doesNotMatch(fs.readFileSync(path.join(state, "progress.md"), "utf8"), /old decision/);
    assert.doesNotMatch(fs.readFileSync(path.join(state, "project-map.md"), "utf8"), /old map/);
    assert.ok(fs.existsSync(path.join(state, "backups")));
    assert.ok(fs.readdirSync(path.join(state, "backups")).length > 0);

    await mockCtx.run("s1", "reset");
    const next = (mockCtx.prompts.at(-1)?.text ?? "").match(/\/compagnon reset ([0-9a-f]{64})/);
    assert.ok(next);
    fs.writeFileSync(path.join(state, "progress.md"), "# Progress\n\nchanged after preview\n", "utf8");
    const backupsBefore = fs.readdirSync(path.join(state, "backups")).length;
    await mockCtx.run("s1", `reset ${next![1]}`);
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /notes changed; preview and confirm again; nothing reset\./);
    assert.match(fs.readFileSync(path.join(state, "progress.md"), "utf8"), /changed after preview/);
    assert.equal(fs.readdirSync(path.join(state, "backups")).length, backupsBefore);
  });
});

test("reset: no notes, invalid token, and off are safe/no-write", async () => {
  await withSandbox(async (project) => {
    fs.mkdirSync(path.join(project, ".compagnon"), { recursive: true });
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);
    await mockCtx.run("s1", "reset");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /No learning notes to reset/);
  });

  await withSandbox(async (project) => {
    const state = writeNotes(project);
    const before = notesContent(state);
    const mockCtx = makeCtx(project);
    await plugin.setup(mockCtx.ctx);
    await mockCtx.run("s1", "reset deadbeef");
    assert.match(mockCtx.prompts.at(-1)?.text ?? "", /notes changed; preview and confirm again; nothing reset\./);
    assert.equal(notesContent(state), before);

    await mockCtx.run("s1", "off");
    const count = mockCtx.prompts.length;
    await mockCtx.run("s1", "reset");
    assert.equal(mockCtx.prompts.length, count);
    assert.equal(notesContent(state), before);
    assert.equal(mockCtx.uiAccessed(), false);
  });
});
