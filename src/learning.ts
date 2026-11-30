/**
 * compagnon — Phase 3 learning tools (`compagnon_lesson`, `compagnon_items`,
 * `compagnon_answer`) via `ctx.tool.transform`. Phases 0–2 kept; Phases 4+ not
 * implemented. native `question` (Phase 2); no extra question tool.
 *
 * - `name`. `input.type:"object"`, `additionalProperties:false`. `required`.
 *   NO `label`, prompt-guidelines, `exposure`, `executionMode`, `prompt text`,
 *   `permission`. guidelines→description/system.
 * - structural `ToolResult{output?,content?,metadata?}`; `content`
 *   `[{type:"text",text}]`; `metadata`. NO `isError`, NO `details`, NO throw.
 *   Doux try/catch → `ToolResult` text.
 * - no-op off `context.sessionID`, `isOff`. `ctx.location.directory`.
 * - `DECK_DIR = compagnonDir()`. deck.ts pure reused; `createLesson`, `addItems`,
 *   `completeLesson`, `answerQuiz`, `gradeCard`, `loadDeck`.
 * - `ctx.session.synthetic` not. `ctx.permission` not. Phase 4 not.
 */

import type { Plugin } from "@opencode/plugin";

import { compagnonDir } from "./config.ts";
import {
  addItems,
  answerQuiz,
  completeLesson,
  createLesson,
  gradeCard,
  loadDeck,
  type Grade,
  type LessonChange,
} from "./deck.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const LESSON_TOOL_NAME = "compagnon_lesson";
export const ITEMS_TOOL_NAME = "compagnon_items";
export const ANSWER_TOOL_NAME = "compagnon_answer";

export const NOTES_MAX = 50;
export const QUIZ_MAX = 50;
export const FLASHCARDS_MAX = 100;
export const CHANGES_MAX = 100;

export const GRADES: readonly Grade[] = ["again", "hard", "good", "easy"];
export const QUIZ_KINDS = ["predict", "check", "diff"] as const;

/** `ctx.session.hook("context")` system addition; no prompt-guidelines. */
export const LEARNING_TOOLS_SYSTEM = [
  `compagnon Phase 3 learning tools:`,
  `\`${LESSON_TOOL_NAME}\` \`action\` \`create\`|\`complete\`; \`create\` title; \`complete\` \`lesson_id\`;`,
  `\`${ITEMS_TOOL_NAME}\` \`lesson_id\` + \`notes\`≤${NOTES_MAX} + \`quiz\`≤${QUIZ_MAX} + \`flashcards\`≤${FLASHCARDS_MAX} + \`changes\`≤${CHANGES_MAX} + \`summary\`;`,
  `\`${ANSWER_TOOL_NAME}\` \`quiz_id\`+\`chosen_index\` (integer, \`chosen_index ?? -1\`) and/or \`card_id\`+\`grade\` (\`again|hard|good|easy\`); no required; never judge grade yourself; no LLM grading.`,
  `Teaching deck \`${LESSON_TOOL_NAME}\`→\`${ITEMS_TOOL_NAME}\`→\`${ANSWER_TOOL_NAME}\`; native \`question\` Phase 2.`,
].join(" ");

// ---------------------------------------------------------------------------
// Structural `Tool.Result` doux (no `@opencode/schema` import)
// ---------------------------------------------------------------------------

type ToolResult = {
  content?: string | ReadonlyArray<{ type: "text"; text: string }>;
  metadata?: Record<string, unknown>;
};

function textResult(text: string, metadata?: Record<string, unknown>): ToolResult {
  return { content: [{ type: "text", text }], ...(metadata !== undefined ? { metadata } : {}) };
}

function safe(fn: () => ToolResult): ToolResult {
  try {
    return fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return textResult(message); // doux; no `isError`, no `details`, no throw
  }
}

async function safeAsync(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return textResult(message); // doux; no `isError`, no `details`, no throw
  }
}

// ---------------------------------------------------------------------------
// Input normalization (souple)
// ---------------------------------------------------------------------------

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function asStringArray(v: unknown, max?: number): string[] {
  if (!Array.isArray(v)) return [];
  const out = v.filter((x): x is string => typeof x === "string");
  return max !== undefined ? out.slice(0, max) : out;
}

function asChanges(v: unknown): LessonChange[] {
  if (!Array.isArray(v)) return [];
  return v.slice(0, CHANGES_MAX).map((c) => {
    const o = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    return {
      ...(typeof o.file === "string" ? { file: o.file } : {}),
      what: asString(o.what),
      why: asString(o.why),
    };
  });
}

// ---------------------------------------------------------------------------
// JSON Schema (`input.type:"object"`, `additionalProperties:false`)
// ---------------------------------------------------------------------------

const STRING = { type: "string" } as const;
const STRINGS = { type: "array", items: { type: "string" } } as const;

const LESSON_CHANGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["what", "why"],
  properties: { file: STRING, what: STRING, why: STRING },
} as const;

const LESSON_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["create", "complete"] },
    title: STRING,
    goal: STRING,
    critique: STRING,
    tags: STRINGS,
    lesson_id: STRING,
    summary: STRING,
    changes: { type: "array", items: LESSON_CHANGE_SCHEMA, maxItems: CHANGES_MAX },
    concepts: STRINGS,
  },
} as const;

const ITEMS_INPUT = {
  type: "object",
  additionalProperties: false,
  required: ["lesson_id"],
  properties: {
    lesson_id: STRING,
    summary: STRING,
    notes: {
      type: "array",
      maxItems: NOTES_MAX,
      items: { type: "object", additionalProperties: false, required: ["title", "body"], properties: { title: STRING, body: STRING } },
    },
    quiz: {
      type: "array",
      maxItems: QUIZ_MAX,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "options", "answer_index"],
        properties: {
          question: STRING,
          options: { type: "array", items: STRING, minItems: 2, maxItems: 4 },
          answer_index: { type: "integer", minimum: 0 },
          explanation: STRING,
          tags: STRINGS,
          kind: { type: "string", enum: [...QUIZ_KINDS] },
        },
      },
    },
    flashcards: {
      type: "array",
      maxItems: FLASHCARDS_MAX,
      items: { type: "object", additionalProperties: false, required: ["front", "back"], properties: { front: STRING, back: STRING, tags: STRINGS } },
    },
    changes: { type: "array", items: LESSON_CHANGE_SCHEMA, maxItems: CHANGES_MAX },
  },
} as const;

const ANSWER_INPUT = {
  type: "object",
  additionalProperties: false,
  properties: {
    quiz_id: STRING,
    chosen_index: { type: "integer" },
    card_id: STRING,
    grade: { type: "string", enum: [...GRADES] },
  },
} as const;

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Register Phase 3 tools; no-op off `context.sessionID` or when `isDenied`; doux. */
export async function registerLearningTools(
  tool: Plugin.Context["tool"],
  isOff: (sid: string) => boolean,
  directory: string,
  isDenied?: (sid: string) => boolean,
  ensureDashboard?: (sid: string) => Promise<string | null> | string | null,
): Promise<void> {
  const DECK_DIR = compagnonDir(); // `DECK_DIR`
  const projectDir = typeof directory === "string" ? directory : "";

  const offNoop = (sid: string): boolean => {
    try {
      if (isOff(sid)) return true;
    } catch {
      return false;
    }
    try {
      return isDenied?.(sid) === true; // e.g. the builder child
    } catch {
      return true;
    }
  };

  await tool.transform((draft) => {
    // ---- compagnon_lesson ----
    draft.add({
      name: LESSON_TOOL_NAME,
      description:
        `OpenCode v2 learning tools. \`${LESSON_TOOL_NAME}\`: \`action\` \`create\` (title required; goal; critique; tags) ` +
        `opens a lesson on the shared deck (\`Lesson ready...\`); \`action\` \`complete\` (\`lesson_id\` required; summary; changes; concepts) ` +
        `closes it with score + coverage (\`Coverage warning...\` for concepts with no tagged flashcard). ` +
        `guidelines→description/system. `,
      input: LESSON_INPUT,
      execute: async (input, context): Promise<ToolResult> =>
        safeAsync(async () => {
          if (offNoop(context.sessionID)) return textResult("compagnon off for this session."); // no-op off
          const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
          const action = asString(i.action);
          if (action === "create") {
            const lesson = createLesson(
              DECK_DIR,
              {
                title: asString(i.title),
                goal: asString(i.goal),
                critique: asString(i.critique),
                tags: asStringArray(i.tags),
              },
              projectDir, // `ctx.location.directory`; `createLesson(DECK_DIR,{...},ctx.location.directory)`
            );
            let dashboardUrl: string | null = null;
            try {
              dashboardUrl = (await ensureDashboard?.(context.sessionID)) ?? null;
            } catch {
              dashboardUrl = null; // the lesson exists; the dashboard is best effort
            }
            return textResult(
              `Lesson ready (${lesson.id}): ${lesson.title}`,
              {
                lesson_id: lesson.id,
                title: lesson.title,
                project: lesson.project,
                ...(dashboardUrl ? { dashboard: dashboardUrl } : {}),
              },
            );
          }
          if (action === "complete") {
            const lesson_id = asString(i.lesson_id);
            const concepts = asStringArray(i.concepts);
            const result = completeLesson(DECK_DIR, {
              lesson_id,
              summary: asString(i.summary),
              changes: asChanges(i.changes),
              concepts,
            });
            const deck = loadDeck(DECK_DIR); // coverage re-read
            const uncovered = concepts.filter((c) => !deck.cards.some((card) => card.tags.includes(c)));
            const base = `Lesson complete (${result.lesson.id}): score ${result.score.correctFirstTry}/${result.score.total}, cards ${result.cards}.`;
            const warn = uncovered.length > 0 ? ` Coverage warning: no tagged flashcard for: ${uncovered.join(", ")}.` : "";
            return textResult(base + warn, {
              lesson_id: result.lesson.id,
              score: result.score,
              cards: result.cards,
              uncovered_concepts: uncovered,
            });
          }
          return textResult(`Unknown action "${action}". Use "create" or "complete".`); // souple `unknown action`
        }),
    });

    // ---- compagnon_items ----
    draft.add({
      name: ITEMS_TOOL_NAME,
      description:
        `\`${ITEMS_TOOL_NAME}\`: append to a live lesson (\`lesson_id\` required). ` +
        `\`notes\`≤${NOTES_MAX}; \`quiz\`≤${QUIZ_MAX} (question, options 2–4, integer \`answer_index\`, explanation, tags, kind \`predict|check|diff\`); ` +
        `\`flashcards\`≤${FLASHCARDS_MAX} (front, back, tags); \`changes\`≤${CHANGES_MAX} (file?, what, why); \`summary\`. ` +
        `\`metadata:{flashcard_ids,quiz_ids}\`; counts. `,
      input: ITEMS_INPUT,
      execute: async (input, context): Promise<ToolResult> =>
        safe(() => {
          if (offNoop(context.sessionID)) return textResult("compagnon off for this session.");
          const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
          const lesson_id = asString(i.lesson_id);
          if (lesson_id === "") return textResult('`lesson_id` is required. Call `compagnon_lesson` first.'); // souple `lesson_id` no
          const notes = Array.isArray(i.notes) ? i.notes.slice(0, NOTES_MAX) : [];
          const quiz = Array.isArray(i.quiz) ? i.quiz.slice(0, QUIZ_MAX) : [];
          const flashcards = Array.isArray(i.flashcards) ? i.flashcards.slice(0, FLASHCARDS_MAX) : [];
          const changes = asChanges(i.changes);
          const result = addItems(DECK_DIR, {
            lesson_id,
            ...(notes.length ? { notes: notes as never } : {}),
            ...(quiz.length ? { quiz: quiz as never } : {}),
            ...(flashcards.length ? { flashcards: flashcards as never } : {}),
            ...(changes.length ? { changes } : {}),
            ...(asString(i.summary) ? { summary: asString(i.summary) } : {}),
          });
          const notesCount = notes.length;
          return textResult(
            `Added ${result.cards.length} flashcards, ${result.quizzes.length} quizzes, ${notesCount} notes.`,
            {
              flashcard_ids: result.cards.map((c) => c.id),
              quiz_ids: result.quizzes.map((q) => q.id),
              notes: notesCount,
              flashcards: result.cards.length,
              quizzes: result.quizzes.length,
            },
          );
        }),
    });

    // ---- compagnon_answer ----
    draft.add({
      name: ANSWER_TOOL_NAME,
      description:
        `\`${ANSWER_TOOL_NAME}\`: grade; no required. ` +
        `\`quiz_id\` != null → \`answerQuiz\` \`chosen_index\` integer \`chosen_index ?? -1\`, \`source:"agent"\`, no LLM; ` +
        `\`Correct\`/\`Not correct\`; \`metadata=result\`. ` +
        `\`card_id\` + \`grade\` (\`again|hard|good|easy\`) → \`gradeCard\`; \`metadata=result\`. ` +
        `never judge grade yourself. pass message when nothing to grade. `,
      input: ANSWER_INPUT,
      execute: async (input, context): Promise<ToolResult> =>
        safe(() => {
          if (offNoop(context.sessionID)) return textResult("compagnon off for this session.");
          const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
          const quiz_id = asString(i.quiz_id);
          const card_id = asString(i.card_id);
          const grade = asString(i.grade);
          const parts: string[] = [];
          const metadata: Record<string, unknown> = {};
          // Grade both when both are supplied; one bad target never hides the other.
          if (quiz_id !== "") {
            try {
              const chosen = Number.isInteger(i.chosen_index) ? (i.chosen_index as number) : -1; // `chosen_index ?? -1`
              const r = answerQuiz(DECK_DIR, {
                quiz_id,
                chosen_index: chosen,
                source: "agent", // no LLM
              });
              parts.push(r.correct ? `Correct. ${r.correct_answer}` : `Not correct. Correct answer: ${r.correct_answer}`);
              Object.assign(metadata, r, { quiz_id });
            } catch (error) {
              parts.push(error instanceof Error ? error.message : String(error));
            }
          }
          if (card_id !== "" && (GRADES as readonly string[]).includes(grade)) {
            try {
              const r = gradeCard(DECK_DIR, { card_id, grade: grade as Grade });
              parts.push(`Graded ${r.card_id} ${grade}; next due ${r.next_due}.`);
              Object.assign(metadata, r, { grade });
            } catch (error) {
              parts.push(error instanceof Error ? error.message : String(error));
            }
          }
          if (parts.length === 0) {
            return textResult("pass: nothing to grade (need `quiz_id`+`chosen_index`, or `card_id`+`grade`)."); // souple
          }
          return textResult(
            parts.join("\n"),
            Object.keys(metadata).length > 0 ? metadata : undefined,
          );
        }),
    });
  });
}
