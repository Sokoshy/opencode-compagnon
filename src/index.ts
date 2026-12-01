/**
 * compagnon — OpenCode V2 plugin entry point.
 *
 * Phase 0 + Phase 1 + Phase 2 + Phase 3 + Phase 4 gate + Phase 5 capture + Phase 6 builder + Phase 7 dashboard + Phase 8 off:
 * - Phase 0: `Plugin.define`, `ctx.skill.transform`, `ctx.command.transform`,
 *   `/compagnon` always registered; `Cleanup`.
 * - Phase 1 restoration/context: fresh `.compagnon/` discovery, active-profile
 *   check, `buildRestoreMessage` pointers on `ctx.session.hook("context")`,
 *   `COMPACT_INSTRUCTIONS` on `ctx.session.hook("compaction")`, and one
 *   best-effort `takeUnreported(compagnonDir())` per `ctx.session.hook("context")`
 *   (before the profile early-return, so the report still arrives when paused).
 * - Phase 2 native `question` + exact `Implement this step` checkpoint
 *   approval: `src/question.ts`, `execute.after`, `form.created` /
 *   `form.replied` / `form.cancelled`, `approveStep(gateFor(sid))` on the
 *   per-session memory-only gate state, no permission call, no synthetic
 *   approval, memory-only.
 * - Phase 3: `ctx.tool.transform` learning tools + `/compagnon` subcommands.
 * - Phase 4: deny-only `ctx.permission.hook("evaluate")` glue
 *   (`src/permission-gate.ts`) on per-session memory-only gate states that are
 *   OFF by default and NEVER loaded from / saved to `config.gate`; real
 *   subcommands `gate`, `ship`, `level`, `mode`, `status` (`level`/`mode`
 *   persist in config, `gate`/`ship` stay memory-only and per session). No
 *   permission reply/list/get/assert, no policy, no `allow`.
 * - Phase 5: capture glue — `execute.after` mutation buffer, one flush on
 *   `session.step.ended` / `session.execution.succeeded` (deck activity,
 *   presented quizzes, approved step, `concepts.json`, build log), and one
 *   due-card synthetic per session on `session.idle` (`resume:false`).
 * - Phase 6: native `compagnon-builder` subagent (`src/builder.ts`), launched
 *   by an approval listener; child inherits the parent model, gets one prompt,
 *   a working-tree diff, then a DATA report on the parent. Builder child
 *   sessions bypass the permission gate and skip every learning hook; parent
 *   gate budget stays 0. `session.deleted` cleans child/parent state.
 * - Phase 7: `/compagnon dashboard on|off|open` via
 *   `src/dashboard-lifecycle.ts` (`createDashboard` untouched); the first
 *   `compagnon_lesson create` starts the server silently, and only
 *   `dashboard open` opens the browser. No start at setup, no UI access.
 *   `dashboard on|off|open` works even when the session is off.
 * - Phase 8: total memory-only `/compagnon off|on` — off silences every
 *   learning hook/tool/permission/builder path (status/dashboard stay), keeps
 *   the disk untouched, and cancels an active builder without a report.
 * - Registration warn-only; hook bodies silent.
 * - `offSessions` memory-only (no persistence).
 * - No `ctx.session.synthetic` except the builder report and Phase 5 due
 *   reminder; no instruction entries, no command editor removals.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Plugin, Skill } from "@opencode/plugin";

import { compagnonDir, defaultConfig, loadConfig, updateConfig, type CompagnonConfig, type CompagnonMode } from "./config.ts";
import { formatModelRef, parseModelRef } from "./model.ts";
import { createBuilderWorktree } from "./worktree.ts";
import { createGateState, MAX_SHIP_MINUTES, MUTATION_BUDGET, setEnabled, ship, type GateState } from "./gate.ts";
import { isValidLevel, levelSpec, syncLevelMode } from "./dial.ts";
import { gatePermissionReason } from "./permission-gate.ts";
import {
  canonicalCaptureTool,
  createDueReminder,
  createTurnBuffer,
  extractPresentedQuizIds,
  flushSession,
  formatQuizReport,
} from "./capture-glue.ts";
import { buildStepText, createBuilder, registerBuilderAgent } from "./builder.ts";
import { createDashboardLifecycle, readDashboardPage } from "./dashboard-lifecycle.ts";
import { openBrowser } from "./dashboard-server.ts";
import { setLearningModeLine } from "./profile.ts";
import { reset as resetNotes, snapshot as resetSnapshot } from "./reset.ts";
import { LEARNING_TOOLS_SYSTEM, registerLearningTools } from "./learning.ts";
import {
  executeAfterIsApproval,
  formApprovalKey,
  formRepliedIsApproval,
  IMPLEMENT_THIS_STEP,
  isQuestionFormCreated,
  questionApprovalKey,
  questionFormId,
  questionFormToolId,
  questionTextFromInput,
  createQuestionApproval,
  QUESTION_SKILL_GUIDELINES,
  QUESTION_SYSTEM,
  QUESTION_TOOL_NAME,
} from "./question.ts";
import { takeUnreported } from "./deck.ts";
import { buildRestoreMessage, readShakyConcepts } from "./restore.ts";
import { discoverStateDir, hasPendingDecision, profileIsActive } from "./state.ts";

/** Package root (parent of `src/`), from `import.meta.url`. */
const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** `packageRoot/skills/compagnon`. */
export const SKILL_DIR = path.join(PKG_DIR, "skills", "compagnon");

/**
 * Instructions appended to compaction; semantic port of pi-compagnon's
 * `COMPACT_INSTRUCTIONS`, name replaced `compagnon`. Pending learning
 * decisions are durable in `progress.md` `## Pending decision`; a pending
 * Implementation checkpoint is NOT an approval; restarting or compacting is
 * not approval; no write budget is granted unless the user answered.
 */
export const COMPACT_INSTRUCTIONS = [
  "compagnon is active in this session.",
  "When summarizing, preserve the learner's pending learning decisions (the `## Pending decision` section of progress.md is the durable record).",
  "A pending Implementation checkpoint is NOT an approval: restarting or compacting is not approval, and no write budget is considered granted unless the user answered the checkpoint.",
].join(" ");

/** Skills shipped with this package, registered without changing their files. */
const PACKAGE_SKILLS: ReadonlyArray<{ id: string; dir: string }> = [
  { id: "compagnon", dir: "compagnon" },
  { id: "compagnon-review", dir: "compagnon-review" },
];

/** Brand helpers for `Skill.Info` strings (no runtime change). */
type SkillInfo = Skill.Info;

/** Read one scalar field from a `---` YAML frontmatter block; `undefined` if absent. */
function frontmatterField(content: string, key: string): string | undefined {
  const match = content.match(new RegExp(`^${key}:[ \\t]*(.+)$`, "m"));
  return match?.[1]?.trim();
}

/** Tracked question form: which session owns it and which tool call it answers. */
interface QuestionFormEntry {
  sid: string;
  toolId?: string;
  question?: string;
}

/** `form.created` question text: form title, else the first field description (real strings only). */
function formCreatedQuestionText(event: unknown): string | undefined {
  try {
    const data = (event as { data?: unknown } | null)?.data;
    if (data === null || typeof data !== "object") return undefined;
    const form = (data as { form?: unknown }).form;
    if (form === null || typeof form !== "object") return undefined;
    const title = (form as { title?: unknown }).title;
    if (typeof title === "string" && title.trim() !== "") return title;
    const fields = (form as { fields?: unknown }).fields;
    if (!Array.isArray(fields)) return undefined;
    for (const field of fields) {
      if (field === null || typeof field !== "object") continue;
      const description = (field as { description?: unknown }).description;
      if (typeof description === "string" && description.trim() !== "") return description;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Session owning a `form.created` form, when present. */
function formCreatedSessionId(event: unknown): string | undefined {
  try {
    const data = (event as { data?: unknown } | null)?.data;
    if (data === null || typeof data !== "object") return undefined;
    const form = (data as { form?: unknown }).form;
    if (form === null || typeof form !== "object") return undefined;
    const sid = (form as { sessionID?: unknown }).sessionID;
    return typeof sid === "string" && sid !== "" ? sid : undefined;
  } catch {
    return undefined;
  }
}

export default Plugin.define({
  id: "compagnon",
  async setup(ctx) {
    // Memory-only off-session set; no persistence (Phase 8 not implemented).
    const offSessions = new Set<string>();
    const isOff = (sid: string): boolean => offSessions.has(sid);

    // ---- Phase 4: settings + memory-only gate (OFF by default) ----
    // `config.gate` is deliberately never read/written: the gate lives in memory.
    let config: CompagnonConfig;
    try {
      config = loadConfig();
    } catch {
      config = defaultConfig();
    }
    const gateStates = new Map<string, GateState>();
    const gateFor = (sid: string): GateState => {
      let state = gateStates.get(sid);
      if (!state) {
        state = createGateState(false);
        gateStates.set(sid, state);
      }
      return state;
    };

    // ---- Phase 7: dashboard lifecycle (never started at setup) ----
    // The first lesson starts it silently; only `dashboard open` opens a browser.
    // config.dashboard is read once at setup; editing config.json needs /reload.
    const dashboard = createDashboardLifecycle({
      getDeckDir: compagnonDir,
      getPort: () => config.dashboard.port,
      getPage: readDashboardPage(PKG_DIR),
      openBrowser,
      notify: async (text, context) => {
        if (!context?.sessionID) return;
        await ctx.session.prompt({
          sessionID: context.sessionID,
          text,
          ...(context.delivery ? { delivery: context.delivery } : {}),
        });
      },
    });

    // ---- Phase 2: exact implementation-checkpoint approval (memory only) ----
    // Native `question`; no persistence, no synthetic. The gate is per session
    // (`gateFor`) so one session's approval never credits another.
    const approval = createQuestionApproval(isOff, gateFor);
    const formAbort = new AbortController();

    // ---- Phase 2/5: tracked question forms (`form.created` → reply) ----
    const questionForms = new Map<string, QuestionFormEntry>();

    /** Events from another project must not touch capture, approvals or cleanup. */
    const sameLocation = (event: unknown): boolean => {
      try {
        const location = (event as { location?: { directory?: unknown } } | null)?.location;
        const dir = location?.directory;
        if (dir === undefined) return true;
        if (typeof dir !== "string") return false;
        return path.resolve(dir) === path.resolve(ctx.location.directory);
      } catch {
        return false;
      }
    };

    /** Per-session adapter for the capture flush (consume only after success). */
    const flushApprovalFor = (sid: string) => ({
      stepApprovedThisTurn: approval.stepApproved(sid),
      newTurn: () => approval.consumeStep(sid),
      isOff,
    });

    // ---- Phase 6: native builder controller + last question per session ----
    const builder = createBuilder({
      session: ctx.session,
      vcs: ctx.vcs,
      cwd: ctx.location.directory,
      isOff,
      resolveModel: () => parseModelRef(config.builderModel),
      createWorktree: (input) => {
        try {
          if (!ctx.worktree || config.builderWorktree === "off" || config.mode === "off") {
            return Promise.resolve(null);
          }
          if (config.builderWorktree === "auto") {
            if (isOff(input.sid)) return Promise.resolve(null);
            const stateDir = discoverStateDir(ctx.location.directory);
            if (stateDir === null || !profileIsActive(path.join(stateDir.dir, "profile.md"))) {
              return Promise.resolve(null);
            }
          }
          return createBuilderWorktree(
            {
              worktree: ctx.worktree,
              projectID: ctx.location.project?.id,
              cwd: ctx.location.directory,
            },
            input,
          );
        } catch {
          return Promise.resolve(null);
        }
      },
    });
    const lastQuestions = new Map<string, string>();
    approval.onApproval((sid, step) => {
      try {
        if (isOff(sid) || builder.isBuilderSession(sid)) return;
        void builder.run(sid, step).catch(() => {});
      } catch {
        // approval never breaks the session
      }
    });

    // ---- Phase 5: capture buffer + due reminder (memory only) ----
    const phase5Abort = new AbortController();
    const phase6Abort = new AbortController();
    const turnBuffer = createTurnBuffer(isOff);
    const dueReminder = createDueReminder();

    // ---- Phase 0 + Phase 2: skill transform (warn-only; add package skills) ----
    try {
      await ctx.skill.transform((draft) => {
        for (const { id, dir } of PACKAGE_SKILLS) {
          try {
            const skillPath = path.join(PKG_DIR, "skills", dir, "SKILL.md");
            const raw = fs.readFileSync(skillPath, "utf8");
            const name = frontmatterField(raw, "name") ?? id;
            const description = frontmatterField(raw, "description");
            // registered `compagnon`/`compagnon-review` content uses native `question`.
            const content = raw;
            // Phase 2 guidelines appended to `compagnon` `description` + skill content.
            const baseDescription = description;
            const isCompagnon = id === "compagnon";
            const fullDescription = isCompagnon
              ? [baseDescription ?? "", QUESTION_SKILL_GUIDELINES].filter((x) => x !== "").join(" ")
              : baseDescription;
            const fullContent = isCompagnon ? `${content}\n\n${QUESTION_SKILL_GUIDELINES}` : content;
            const skill: SkillInfo = {
              id: id as SkillInfo["id"],
              name: name as SkillInfo["name"],
              autoinvoke: false, // source `disable-model-invocation: true`
              path: skillPath as SkillInfo["path"],
              content: fullContent,
              ...(fullDescription !== undefined && fullDescription !== "" ? { description: fullDescription } : {}),
            };
            draft.add(skill);
          } catch (error) {
            console.warn(`[compagnon] skill "${id}" registration failed:`, error);
          }
        }
      });
    } catch (error) {
      console.warn("[compagnon] skill transform failed:", error);
    }

    // ---- Phase 6: builder agent (upsert via transform; no reload) ----
    try {
      if (ctx.agent && typeof ctx.agent.transform === "function") {
        await ctx.agent.transform((editor) => {
          registerBuilderAgent(editor);
        });
      }
    } catch (error) {
      console.warn("[compagnon] builder agent transform failed:", error);
    }

    // ---- Phase 0 + Phase 3: `/compagnon` always registered (warn-only) ----
    try {
      await ctx.command.transform((draft) => {
        draft.add({
          name: "compagnon",
          description: "Compagnon OpenCode V2",
          execute: async ({ sessionID, prompt, delivery }) => {
            try {
              const text = typeof prompt?.text === "string" ? prompt.text : "";
              const args = text.trim().split(/\s+/).filter((part) => part !== "");
              const sub = (args[0] ?? "").toLowerCase();
              const reply = async (message: string): Promise<void> => {
                await ctx.session.prompt({
                  sessionID,
                  text: message,
                  ...(delivery ? { delivery } : {}),
                });
              };
              const off = isOff(sessionID);
              const allowedOff =
                sub === "" ||
                sub === "off" ||
                sub === "on" ||
                sub === "status" ||
                sub === "dashboard";
              if (off && !allowedOff) return;
              if (sub === "learn") {
                const skills = [
                  ...(prompt.skills ?? []),
                  ...((prompt.skills ?? []).some((skill) => skill.id === "compagnon") ? [] : [{ id: "compagnon" }]),
                ];
                await ctx.session.prompt({
                  sessionID,
                  text: args.slice(1).join(" ") || text,
                  ...(prompt.files ? { files: prompt.files } : {}),
                  ...(prompt.agents ? { agents: prompt.agents } : {}),
                  ...(skills.length ? { skills } : {}),
                  ...(delivery ? { delivery } : {}),
                });
                return;
              }
              if (sub === "gate") {
                const value = (args[1] ?? "").toLowerCase();
                if (value !== "on" && value !== "off") {
                  await reply("compagnon gate: usage — /compagnon gate on|off.");
                  return;
                }
                const gate = gateFor(sessionID);
                setEnabled(gate, value === "on"); // memory only, per session; the config file is untouched
                await reply(`compagnon gate: ${value}.`);
                return;
              }
              if (sub === "ship") {
                const first = args[1] ?? "";
                const numeric = /^\d+(?:\.\d+)?$/.test(first);
                const requested = numeric ? Number(first) : 10;
                const minutes =
                  Number.isFinite(requested) && requested > 0
                    ? Math.min(requested, MAX_SHIP_MINUTES)
                    : 10;
                const reason = (numeric ? args.slice(2) : args.slice(1)).join(" ").trim();
                if (reason === "") {
                  await reply("compagnon ship: usage — /compagnon ship [minutes] <reason> (reason required).");
                  return;
                }
                const gate = gateFor(sessionID);
                ship(gate, minutes, reason, Date.now()); // memory only, per session
                await reply(
                  `compagnon ship: open for ${minutes} minute(s) — ${reason}. Gate stays ${gate.enabled ? "on" : "off"}.`,
                );
                return;
              }
              if (sub === "model") {
                const raw = (args[1] ?? "").trim();
                if (raw === "") {
                  await reply("compagnon model: usage — /compagnon model <provider/model[#variant]|inherit>.");
                  return;
                }
                const value = raw.toLowerCase() === "inherit" ? "" : raw;
                if (value !== "") {
                  const ref = parseModelRef(value);
                  if (ref === null) {
                    await reply("compagnon model: invalid reference — use provider/model[#variant].");
                    return;
                  }
                  const models = (ctx as unknown as {
                    model?: { get?: (providerID: string, modelID: string) => { variants?: readonly string[] } | undefined };
                  }).model;
                  if (typeof models?.get === "function") {
                    const info = models.get(ref.providerID, ref.id);
                    if (!info) {
                      await reply(`compagnon model: not available — ${formatModelRef(ref)}.`);
                      return;
                    }
                    const variants = Array.isArray(info.variants) ? info.variants : [];
                    if (ref.variant !== undefined && variants.length > 0 && !variants.includes(ref.variant)) {
                      await reply(`compagnon model: unknown variant — ${formatModelRef(ref)}.`);
                      return;
                    }
                  }
                }
                const old = config.builderModel;
                config.builderModel = value;
                if (!updateConfig({ builderModel: config.builderModel })) {
                  config.builderModel = old;
                  await reply("compagnon model: not saved.");
                  return;
                }
                await reply(
                  value === ""
                    ? "compagnon model: builder inherits the parent model."
                    : `compagnon model: builder ${value}.`,
                );
                return;
              }
              if (sub === "worktree") {
                const value = (args[1] ?? "").toLowerCase();
                if (value !== "auto" && value !== "on" && value !== "off") {
                  await reply("compagnon worktree: usage — /compagnon worktree auto|on|off.");
                  return;
                }
                const old = config.builderWorktree;
                config.builderWorktree = value;
                if (!updateConfig({ builderWorktree: config.builderWorktree })) {
                  config.builderWorktree = old;
                  await reply("compagnon worktree: not saved.");
                  return;
                }
                await reply(`compagnon worktree: ${value}.`);
                return;
              }
              if (sub === "level") {
                const raw = args[1] ?? "";
                const level = Number(raw);
                if (raw === "" || !isValidLevel(level)) {
                  await reply("compagnon level: usage — /compagnon level 0..5.");
                  return;
                }
                const oldLevel = config.level;
                const oldMode = config.mode;
                config.level = level;
                syncLevelMode(config, "level"); // never touches pause/resume or the gate
                if (!updateConfig({ level: config.level, mode: config.mode })) {
                  config.level = oldLevel;
                  config.mode = oldMode;
                  await reply("compagnon level: not saved.");
                  return;
                }
                await reply(`compagnon level: ${config.level} (${levelSpec(config.level).name}), mode ${config.mode}.`);
                return;
              }
              if (sub === "mode") {
                const value = (args[1] ?? "").toLowerCase();
                if (!["sidecar", "inline", "light", "off"].includes(value)) {
                  await reply("compagnon mode: usage — /compagnon mode sidecar|inline|light|off.");
                  return;
                }
                const oldLevel = config.level;
                const oldMode = config.mode;
                config.mode = value as CompagnonMode;
                syncLevelMode(config, "mode"); // never touches pause/resume or the gate
                if (!updateConfig({ level: config.level, mode: config.mode })) {
                  config.level = oldLevel;
                  config.mode = oldMode;
                  await reply("compagnon mode: not saved.");
                  return;
                }
                await reply(`compagnon mode: ${config.mode}, level ${config.level} (${levelSpec(config.level).name}).`);
                return;
              }
              if (sub === "status") {
                const stateDir = discoverStateDir(ctx.location.directory);
                const active = stateDir !== null && profileIsActive(path.join(stateDir.dir, "profile.md"));
                const pending = stateDir !== null && hasPendingDecision(path.join(stateDir.dir, "progress.md"));
                const gate = gateFor(sessionID);
                const now = Date.now();
                const shipLeft =
                  gate.shipUntil !== null && gate.shipUntil > now
                    ? `${Math.ceil((gate.shipUntil - now) / 60_000)} min (${gate.shipReason ?? ""})`
                    : "none";
                const dashUrl = dashboard.url();
                const dashOwned = dashboard.owned();
                const dashText = dashUrl
                  ? `active at ${dashUrl}${dashOwned ? "" : " (detached — owned by another session)"}`
                  : "off";
                const offPrefix = off ? "session off (memory only) — /compagnon on to resume; " : "";
                const worktreeEffective =
                  config.builderWorktree === "on" ||
                  (config.builderWorktree === "auto" && !off && config.mode !== "off" && active);
                const worktreeText =
                  config.builderWorktree === "auto"
                    ? `auto (${worktreeEffective ? "on" : "off"})`
                    : config.builderWorktree;
                await reply(
                  `${offPrefix}compagnon: gate ${gate.enabled ? "on" : "off"}, budget ${gate.budget}/${MUTATION_BUDGET}, ship ${shipLeft}; ` +
                    `dashboard ${dashText}; ` +
                    `state ${stateDir?.dir ?? "none"} (${active ? "active" : "inactive"}), pending ${pending ? "yes (pending decision)" : "no"}; ` +
                    `builder model ${config.builderModel || "parent"}, worktree ${worktreeText}; ` +
                    `mode ${config.mode}, level ${config.level} (${levelSpec(config.level).name}).`,
                );
                return;
              }
              if (sub === "dashboard") {
                const value = (args[1] ?? "").toLowerCase();
                if (value === "on") {
                  // start notifies "Dashboard: url" or "Dashboard unavailable." (no browser)
                  await dashboard.start({
                    sessionID,
                    delivery: delivery ?? undefined,
                  });
                  return;
                }
                if (value === "off") {
                  const detached = dashboard.url() !== null && !dashboard.owned();
                  dashboard.stop();
                  await reply(
                    `compagnon dashboard: stopped${detached ? " (detached — owned by another session)" : ""}.`,
                  );
                  return;
                }
                if (value === "open") {
                  const url = await dashboard.open({
                    sessionID,
                    delivery: delivery ?? undefined,
                  });
                  await reply(url ? `Dashboard opened: ${url}` : "Dashboard unavailable.");
                  return;
                }
                await reply("compagnon dashboard: usage — /compagnon dashboard on|off|open.");
                return;
              }
              if (sub === "pause" || sub === "resume") {
                const mode = sub === "pause" ? "paused" : "active";
                const stateDir = discoverStateDir(ctx.location.directory);
                const profile = stateDir ? path.join(stateDir.dir, "profile.md") : null;
                if (profile === null || !fs.existsSync(profile)) {
                  await reply("No learner profile in this project — run /compagnon learn first.");
                  return;
                }
                if (!setLearningModeLine(profile, mode)) {
                  await reply("Could not update profile.md.");
                  return;
                }
                if (mode === "paused") {
                  await reply("Learning mode: paused — no more checkpoints; notes and deck are kept.");
                  return;
                }
                await reply(
                  "Learning mode: active — resuming. A pending checkpoint is re-presented (pausing/resuming is not approval).",
                );
                try {
                  await ctx.session.synthetic({
                    sessionID,
                    text:
                      "Learning was resumed. Re-read .compagnon/progress.md for pending decisions and re-present any pending Implementation checkpoint in full before coding: pausing or resuming is not approval.",
                    description: "compagnon-resume",
                  });
                } catch {
                  // resume never breaks the session
                }
                return;
              }
              if (sub === "reset") {
                try {
                  const token = args[1];
                  if (token === undefined) {
                    const snap = resetSnapshot(ctx.location.directory);
                    const files = Object.keys(snap.notes);
                    if (!snap.state || snap.fingerprint === null || files.length === 0) {
                      await reply("No learning notes to reset in this project.");
                      return;
                    }
                    await reply(
                      `Reset preview: ${files.join(", ")}. Nothing was touched. To confirm, run /compagnon reset ${snap.fingerprint}.`,
                    );
                    return;
                  }
                  const result = resetNotes(ctx.location.directory, token);
                  if (result.status === "done") {
                    await reply(
                      `Learning notes reset. Backup: ${result.backupDir ?? "unknown"}. Global learner profile (learner.md) is untouched.`,
                    );
                    return;
                  }
                  if (result.status === "stale") {
                    await reply("notes changed; preview and confirm again; nothing reset.");
                    return;
                  }
                  if (result.status === "failed") {
                    await reply(
                      `Reset failed: ${result.error ?? "unknown error"}${
                        result.backupDir ? ` Backup: ${result.backupDir}.` : ""
                      }`,
                    );
                    return;
                  }
                  if (result.status === "no_notes") {
                    await reply("No learning notes to reset in this project.");
                    return;
                  }
                  if (result.status === "preview") {
                    await reply(`Reset preview: ${result.files.join(", ")}. Nothing was touched.`);
                    return;
                  }
                  await reply("Reset failed: unexpected result; nothing reset.");
                  return;
                } catch (error) {
                  await reply(`Reset failed: ${error instanceof Error ? error.message : String(error)}`);
                  return;
                }
              }
              if (sub === "off") {
                offSessions.add(sessionID); // memory only
                builder.cancel(sessionID); // stop a running builder, no report
                turnBuffer.drain(sessionID); // discard unfinished capture
                lastQuestions.delete(sessionID);
                gateStates.delete(sessionID); // the gate is per session
                approval.clearSession(sessionID);
                for (const [formId, entry] of [...questionForms]) {
                  if (entry.sid === sessionID) questionForms.delete(formId);
                }
                return;
              }
              if (sub === "on") {
                offSessions.delete(sessionID);
                return;
              }
              // `pause|resume|reset` are safe no-ops; none touches the gate.
            } catch {
              // a command never breaks the session
            }
          },
        });
      });
    } catch (error) {
      console.warn("[compagnon] command registration failed:", error);
    }

    // ---- Phase 4: deny-only permission gate (memory-only, per-session state) ----
    try {
      await ctx.permission.hook("evaluate", (event) => {
        try {
          const reason = gatePermissionReason(gateFor(event.sessionID), event, {
            cwd: ctx.location.directory,
            pkgDir: PKG_DIR,
            now: Date.now(),
            level: config.level,
            isOff,
            isBuilderSession: builder.isBuilderSession,
          });
          if (reason) {
            event.effect = "deny"; // only ever an explicit deny; never `allow`
            event.message = reason;
          }
        } catch {
          // the gate never blocks a session by accident
        }
      });
    } catch (error) {
      console.warn("[compagnon] permission hook registration failed:", error);
    }

    // ---- Phase 3: learning tools (warn-only; no-op bodies when off) ----
    try {
      await registerLearningTools(
        ctx.tool,
        isOff,
        ctx.location.directory,
        (sid) => builder.isBuilderSession(sid),
        (sid) => dashboard.start({ sessionID: sid }, { notify: false }),
      );
    } catch (error) {
      console.warn("[compagnon] tool registration failed:", error);
    }

    // ---- Phase 1: restoration on context, fresh read, no cache, silent ----
    try {
      await ctx.session.hook("context", (event) => {
        if (isOff(event.sessionID)) return;
        if (builder.isBuilderSession(event.sessionID)) return;
        try {
          // Dashboard quiz report first: it must arrive even when the profile is inactive.
          try {
            const rows = takeUnreported(compagnonDir());
            if (rows.length > 0) {
              event.system.push({ type: "text", text: formatQuizReport(rows) });
            }
          } catch {
            // reporting is best-effort
          }
          const stateDir = discoverStateDir(ctx.location.directory); // no cache
          if (!stateDir) return;
          const profile = path.join(stateDir.dir, "profile.md");
          if (!profileIsActive(profile)) return; // active iff profileIsActive
          const shaky = readShakyConcepts(compagnonDir()); // global deck; fail-open; NOT stateDir.dir
          const message = buildRestoreMessage(stateDir.dir, SKILL_DIR, shaky); // pointers only
          event.system.push({ type: "text", text: message }); // not reassigned
          event.system.push({ type: "text", text: QUESTION_SYSTEM }); // Phase 2; no-op off (checked)
          event.system.push({ type: "text", text: LEARNING_TOOLS_SYSTEM }); // Phase 3; active profile only
        } catch {
          // restoration never breaks the session
        }
      });
    } catch (error) {
      console.warn("[compagnon] context hook registration failed:", error);
    }

    // ---- Phase 1: compaction instructions; restoration reapplied by context ----
    try {
      await ctx.session.hook("compaction", (event) => {
        if (isOff(event.sessionID)) return;
        if (builder.isBuilderSession(event.sessionID)) return;
        try {
          event.system.push({ type: "text", text: COMPACT_INSTRUCTIONS }); // not reassigned
        } catch {
          // compaction must proceed unchanged
        }
      });
    } catch (error) {
      console.warn("[compagnon] compaction hook registration failed:", error);
    }

    // ---- Phase 2: `execute.after` native `question`, exact approval ----
    try {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (builder.isBuilderSession(event.sessionID)) return; // builder child
          if (isOff(event.sessionID)) return; // no-op off
          if (event.tool !== QUESTION_TOOL_NAME) return;
          const question = questionTextFromInput(event.input); // native `questions[0].question`
          if (question !== undefined) lastQuestions.set(event.sessionID, question);
          if (!executeAfterIsApproval(event)) return; // completed + real result + exact proof; not `event.input`
          if (event.status !== "completed") return; // narrow; `status:"error"` no
          const sid = event.sessionID;
          const toolId = String(event.id);
          const tracked = [...questionForms.entries()].find(
            ([, entry]) => entry.toolId === toolId && entry.sid === sid,
          );
          // Same unified key as `form.created`'s `tool.id`, else the call id.
          const key = questionApprovalKey(toolId);
          if (approval.stepApproved(sid)) {
            // `form.replied` already approved this response; remember the key so
            // a replayed event cannot approve again after the flush.
            approval.approveOnce(key, sid);
            if (tracked) questionForms.delete(tracked[0]);
            return;
          }
          if (!approval.approveOnce(key, sid)) {
            if (tracked) questionForms.delete(tracked[0]);
            return;
          }
          approval.approveImplementationCheckpoint(
            sid,
            buildStepText(question ?? lastQuestions.get(sid), IMPLEMENT_THIS_STEP),
          ); // exact `Implement this step`
          if (tracked) questionForms.delete(tracked[0]);
        } catch {
          // approval never breaks a tool call
        }
      });
    } catch (error) {
      console.warn("[compagnon] execute.after hook registration failed:", error);
    }

    // ---- Phase 5: capture completed write-tool results (memory buffer) ----
    try {
      await ctx.tool.hook("execute.after", (event) => {
        try {
          if (isOff(event.sessionID)) return;
          if (builder.isBuilderSession(event.sessionID)) return;
          if (event.status !== "completed") return;
          turnBuffer.record(
            event.sessionID,
            canonicalCaptureTool(event.tool),
            event.status,
            event.result,
          );
        } catch {
          // capture never breaks a tool call
        }
      });
    } catch (error) {
      console.warn("[compagnon] capture hook registration failed:", error);
    }

    // ---- Phase 2: `form.created` / `form.replied` / `form.cancelled` ----
    try {
      const formEvents = ctx.event.subscribe({
        types: ["form.created", "form.replied", "form.cancelled"],
        signal: formAbort.signal,
      });
      void (async () => {
        try {
          for await (const event of formEvents) {
            try {
              if (!sameLocation(event)) continue;
              const type = (event as { type?: unknown }).type;
              if (type === "form.created") {
                const sid = formCreatedSessionId(event);
                if (sid === undefined) continue;
                if (isOff(sid)) continue; // no-op off
                if (builder.isBuilderSession(sid)) continue; // builder child
                if (!isQuestionFormCreated(event)) continue; // non-question forms are not approvals
                const formId = questionFormId(event);
                if (formId === undefined) continue;
                const toolId = questionFormToolId(event);
                const question = formCreatedQuestionText(event);
                questionForms.set(formId, {
                  sid,
                  ...(toolId !== undefined ? { toolId } : {}),
                  ...(question !== undefined ? { question } : {}),
                });
                continue;
              }
              const data = (event as { data?: Record<string, unknown> }).data;
              const sid = data?.sessionID;
              if (typeof sid !== "string") continue;
              if (isOff(sid)) continue; // no-op off
              if (builder.isBuilderSession(sid)) continue; // builder child
              const formId = typeof data?.id === "string" ? data.id : "";
              if (type === "form.cancelled") {
                if (formId !== "") questionForms.delete(formId); // no approval; never revoke
                continue;
              }
              if (type !== "form.replied") continue;
              if (formId === "" || !questionForms.has(formId)) continue;
              const entry = questionForms.get(formId);
              if (!entry || entry.sid !== sid) continue; // never credit another session's form
              // Unified key with `execute.after` when the form carries its tool id.
              const key = entry.toolId !== undefined ? questionApprovalKey(entry.toolId) : formApprovalKey(formId);
              if (approval.stepApproved(sid)) {
                approval.approveOnce(key, sid); // remember the key; the form is spent
                questionForms.delete(formId); // already approved by `execute.after`
                continue;
              }
              if (!formRepliedIsApproval(event, new Set(questionForms.keys()))) {
                questionForms.delete(formId); // the form is answered; it cannot approve anything else
                continue;
              }
              const answer = Object.values(
                (data?.answer as Record<string, unknown> | undefined) ?? {},
              ).find((value) => value === IMPLEMENT_THIS_STEP);
              const step = buildStepText(
                entry.question ?? lastQuestions.get(sid),
                typeof answer === "string" ? answer : IMPLEMENT_THIS_STEP,
              );
              if (!approval.approveOnce(key, sid)) {
                questionForms.delete(formId);
                continue;
              }
              approval.approveImplementationCheckpoint(sid, step); // NOT `form.created`, NOT `form.cancelled`
              questionForms.delete(formId);
            } catch {
              // form event never breaks the session
            }
          }
        } catch {
          // stream ends / aborted; never break setup
        }
      })();
    } catch (error) {
      console.warn("[compagnon] form event subscription failed:", error);
    }

    // ---- Phase 5: turn flush on step.ended / execution.succeeded ----
    try {
      const turnEvents = ctx.event.subscribe({
        types: ["session.step.ended", "session.execution.succeeded"],
        signal: phase5Abort.signal,
      });
      void (async () => {
        try {
          for await (const event of turnEvents) {
            try {
              if (!sameLocation(event)) continue;
              const sid = event.data?.sessionID;
              if (typeof sid !== "string" || isOff(sid)) continue;
              if (builder.isBuilderSession(sid)) continue;
              let presented: string[] = [];
              if (event.type === "session.step.ended") {
                try {
                  const messages = await ctx.session.context({ sessionID: sid });
                  presented = extractPresentedQuizIds(messages, event.data.assistantMessageID);
                } catch {
                  presented = [];
                }
              }
              flushSession(sid, {
                buffer: turnBuffer,
                approval: flushApprovalFor(sid),
                cwd: ctx.location.directory,
                presentedQuizIds: presented,
                isBuilderSession: builder.isBuilderSession,
              });
            } catch {
              // a turn event never breaks the session
            }
          }
        } catch {
          // stream ends / aborted; never break setup
        }
      })();
    } catch (error) {
      console.warn("[compagnon] capture event subscription failed:", error);
    }

    // ---- Phase 5: idle — residual flush + one due-card reminder ----
    try {
      const idleEvents = ctx.event.subscribe({
        types: ["session.idle"],
        signal: phase5Abort.signal,
      });
      void (async () => {
        try {
          for await (const event of idleEvents) {
            try {
              if (!sameLocation(event)) continue;
              const sid = event.data?.sessionID;
              if (typeof sid !== "string" || isOff(sid)) continue;
              if (builder.isBuilderSession(sid)) continue;
              flushSession(sid, {
                buffer: turnBuffer,
                approval: flushApprovalFor(sid),
                cwd: ctx.location.directory,
                presentedQuizIds: [],
                isBuilderSession: builder.isBuilderSession,
              });
              await dueReminder(sid, {
                isOff,
                config,
                ctx,
                isBuilderSession: builder.isBuilderSession,
              });
            } catch {
              // idle handling never breaks the session
            }
          }
        } catch {
          // stream ends / aborted; never break setup
        }
      })();
    } catch (error) {
      console.warn("[compagnon] idle event subscription failed:", error);
    }

    // ---- Phase 6: builder child/parent deletion cleanup ----
    try {
      const deleteEvents = ctx.event.subscribe({
        types: ["session.deleted"],
        signal: phase6Abort.signal,
      });
      void (async () => {
        try {
          for await (const event of deleteEvents) {
            try {
              if (!sameLocation(event)) continue;
              const sid = event.data?.sessionID;
              if (typeof sid !== "string") continue;
              offSessions.delete(sid);
              turnBuffer.drain(sid);
              builder.sessionDeleted(sid);
              lastQuestions.delete(sid);
              gateStates.delete(sid);
              approval.clearSession(sid);
              for (const [formId, entry] of [...questionForms]) {
                if (entry.sid === sid) questionForms.delete(formId);
              }
            } catch {
              // deletion handling never breaks the session
            }
          }
        } catch {
          // stream ends / aborted; never break setup
        }
      })();
    } catch (error) {
      console.warn("[compagnon] session deletion subscription failed:", error);
    }

    // Phase 2/5/6 cleanup: abort subscriptions, clear buffers/listeners; idempotent.
    return () => {
      formAbort.abort();
      phase5Abort.abort();
      phase6Abort.abort();
      turnBuffer.clear();
      lastQuestions.clear();
      questionForms.clear();
      gateStates.clear();
      offSessions.clear();
      builder.cleanup();
      dashboard.cleanup();
      approval.clear(); // clear `approvalListeners` + `approvedKeys`/`approvalKeys`
    };
  },
});
