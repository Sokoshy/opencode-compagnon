/**
 * compagnon — Phase 4 permission gate glue (OpenCode `permission.evaluate`).
 *
 * Pure gate.ts owns the decision; dial.ts owns the level 3+ shape-check. This
 * module only translates an OpenCode `PermissionEvaluation` into the tool names
 * and inputs those bricks understand, and composes them in the documented
 * order: the level shape-check runs FIRST (a level refusal must not consume an
 * approval budget), then `decide()`.
 *
 * Invariants:
 * - deny-only: the caller sets `effect = "deny"` only when this module returns
 *   a reason. Nothing here ever returns/allows/writes `effect`.
 * - no throw: every entry point catches internal errors and returns null
 *   (fail-open) or an explicit deny reason.
 * - every resource is inspected, not only `resources[0]`: shell commands are
 *   all analysed, edit paths are all checked, and an exemption is granted only
 *   when every path is exempt. One permission event consumes at most one budget
 *   unit.
 * - no invented fields: `permissionGateInputs` copies real strings from
 *   `metadata` / `resources` and never fabricates a path or command.
 * - unknown actions are fail-open unless the payload carries a path-like
 *   resource, in which case they are treated as an edit. Known read-only
 *   actions (`read`, `grep`, `glob`, `webfetch`, `question`, …) stay ungated.
 * - an uninspectable shell (`action` maps to bash but no non-empty command) is
 *   an explicit deny, never a silent allow.
 * - level 3+ edit without provable added text is refused: the shape rule cannot
 *   be verified, so it must not fail-open.
 */

import {
  analyzeBashCommand,
  decide,
  isBashMutating,
  isPathExempt,
  type GateState,
} from "./gate.ts";
import { shapeCheckAddedText } from "./dial.ts";

/** Minimal structural subset of `PermissionEvaluation` used here. */
export interface PermissionEvaluationLike {
  readonly sessionID: string;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  readonly metadata?: Record<string, unknown>;
  /** `PermissionEvaluation.effect`; an already-denied event is never re-decided. */
  readonly effect?: string;
}

/** pi-compagnon `extensions/index.ts:182` — scripts and build files count. */
const CODE_FILE_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|pyi|go|rs|java|rb|cs|c|h|cpp|hpp|swift|kt|sql|php|sh|bash|zsh|ksh|fish|ps1|psm1|mk|cmake)(?=[\s"'`>|;),}]|$)|(?:^|[\s"'`>|;),}])(?:makefile|gnumakefile|justfile|cmakelists\.txt|\.envrc)(?=[\s"'`>|;),}]|$)/i;

/** pi-compagnon `extensions/index.ts:183-184`. */
const SHAPE_HINT =
  "Level 3+: function bodies are yours to write — I provide skeletons, signatures and hints (ask for the hint ladder L0–L4). Change the dial with /compagnon level <0-5> if you want me to write them.";

const SHAPE_SHELL = `${SHAPE_HINT} (Blocked: shell command writes code — use write/edit for code files, or /compagnon level if this is your decision.)`;
const SHAPE_UNDO = `${SHAPE_HINT} (Blocked: undo could restore reserved code — use /compagnon level or git yourself.)`;
const SHAPE_UNAVAILABLE = `${SHAPE_HINT} (Blocked: shape check unavailable at level 3 — the edit payload carries no added text, so the shape rule cannot be verified.)`;
const SHELL_UNINSPECTABLE =
  "compagnon: shell command not inspectable — the permission event carries no non-empty command; refusing to guess. [compagnon gate]";

/** Text-writing canonicals: `write`/`patch` map to `edit`; hashline tools keep their name. */
const TEXT_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "replace", "replace_match", "insert"]);

/** Actions that carry added text; path-only aliases (`delete_file`, …) do not. */
const TEXT_WRITE_ACTIONS: ReadonlySet<string> = new Set([
  "edit",
  "patch",
  "apply_patch",
  "write",
  "write_file",
  "create_file",
  "replace",
  "replace_match",
  "insert",
]);

/** OpenCode permission action → gate tool name; null = not gated (fail-open). */
const CANONICAL_TOOLS: Readonly<Record<string, string>> = {
  shell: "bash",
  bash: "bash",
  powershell: "bash",
  patch: "edit",
  apply_patch: "edit",
  write: "edit",
  write_file: "edit",
  create_file: "edit",
  delete_file: "edit",
  edit: "edit",
  replace: "replace",
  replace_match: "replace_match",
  insert: "insert",
  copy: "copy",
  copy_file: "copy",
  move: "move",
  move_file: "move",
  undo_last_change: "undo_last_change",
};

/**
 * Known non-mutating actions: never mapped, even when their resources look like
 * paths. Any other unmapped action without a path-like resource stays fail-open.
 */
const READ_ONLY_ACTIONS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "glob",
  "list",
  "ls",
  "webfetch",
  "websearch",
  "question",
  "subagent",
  "task",
  "execute",
  "codemode",
  "skill",
  "todowrite",
  "todoread",
  "lsp",
  "codesearch",
]);

export function canonicalGateTool(action: string): string | null {
  if (typeof action !== "string") return null;
  return CANONICAL_TOOLS[action.trim().toLowerCase()] ?? null;
}

function resourcesOf(e: PermissionEvaluationLike): ReadonlyArray<string> {
  return Array.isArray(e.resources) ? e.resources : [];
}

function metadataOf(e: PermissionEvaluationLike): Record<string, unknown> {
  const md = e.metadata;
  return md !== null && typeof md === "object" && !Array.isArray(md)
    ? (md as Record<string, unknown>)
    : {};
}

/** Bare path, relative/absolute path or single filename with an extension. */
function isPathLike(value: string): boolean {
  const s = value.trim();
  if (s === "") return false;
  if (/^(?:~|\.{1,2}[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(s)) return true;
  if (s.includes("/") || s.includes("\\")) return true;
  return /^[^\s\\/]+\.[A-Za-z0-9]{1,10}$/.test(s);
}

function hasPathLikePayload(e: PermissionEvaluationLike): boolean {
  const md = metadataOf(e);
  for (const value of [md.path, md.filePath, md.file]) {
    if (typeof value === "string" && isPathLike(value)) return true;
  }
  return resourcesOf(e).some((r) => typeof r === "string" && isPathLike(r));
}

/**
 * Canonical gate tool for a full evaluation: the action mapping, else `edit`
 * when an unknown action carries a path-like resource. Read-only actions stay
 * unmapped; unmapped actions without paths stay fail-open.
 */
export function canonicalGateToolForPermission(e: PermissionEvaluationLike): string | null {
  try {
    const known = canonicalGateTool(e.action);
    if (known !== null) return known;
    const action = typeof e.action === "string" ? e.action.trim().toLowerCase() : "";
    if (READ_ONLY_ACTIONS.has(action)) return null;
    return hasPathLikePayload(e) ? "edit" : null;
  } catch {
    return null;
  }
}

/** One inspectable target (a command or a path), both optional. */
export interface PermissionGateInput {
  path?: string;
  command?: string;
}

function uniqueStrings(values: ReadonlyArray<unknown>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/** Every real target carried by the event, metadata first then all resources. */
export function permissionGateInputs(
  e: PermissionEvaluationLike,
  canonical: string,
): PermissionGateInput[] {
  try {
    const md = metadataOf(e);
    const resources = resourcesOf(e);
    if (canonical === "bash") {
      return uniqueStrings([md.command, md.cmd, ...resources]).map((command) => ({ command }));
    }
    return uniqueStrings([md.path, md.filePath, md.file, ...resources]).map((path) => ({ path }));
  } catch {
    return [];
  }
}

/** First target only; kept for callers that need the original single shape. */
export function permissionGateInput(
  e: PermissionEvaluationLike,
  canonical: string,
): PermissionGateInput {
  try {
    return permissionGateInputs(e, canonical)[0] ?? {};
  } catch {
    return {};
  }
}

/** Added lines of a unified diff, excluding file headers (`+++`). */
function addedLinesFromDiff(diff: string): string {
  return diff
    .split(/\r\n|\r|\n/)
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1))
    .join("\n");
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Concatenate the added text channels the permission payload may carry. */
function collectAddedText(md: Record<string, unknown>): string {
  const added: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string") added.push(value);
  };
  push(md.content);
  push(md.text);
  push(md.replacement);
  push(md.newText);
  if (Array.isArray(md.edits)) {
    for (const edit of md.edits) {
      const e = recordOf(edit);
      if (e === null) continue;
      push(e.newText);
      push(e.text);
    }
  }
  if (typeof md.diff === "string") push(addedLinesFromDiff(md.diff));
  if (Array.isArray(md.files)) {
    for (const file of md.files) push(recordOf(file)?.content);
  }
  push(recordOf(md.file)?.content);
  return added.join("\n");
}

function codeExtension(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  return dot >= 0 ? filePath.slice(dot).toLowerCase() : "";
}

/**
 * Level 3+ shape-check composed on top of the gate. Returns a deny reason or
 * null (allow / not applicable). No budget is touched here.
 */
export function shapeCheckForPermission(
  e: PermissionEvaluationLike,
  canonical: string,
  level: number,
): string | null {
  try {
    if (typeof level !== "number" || !Number.isFinite(level) || level < 3) return null;
    const action = typeof e.action === "string" ? e.action.trim().toLowerCase() : "";
    if (canonical === "bash") {
      for (const { command } of permissionGateInputs(e, "bash")) {
        if (typeof command !== "string" || command.trim() === "") continue;
        if (isBashMutating(command) && CODE_FILE_RE.test(command)) return SHAPE_SHELL;
      }
      return null;
    }
    if (TEXT_WRITE_TOOLS.has(canonical) && TEXT_WRITE_ACTIONS.has(action)) {
      const addedText = collectAddedText(metadataOf(e));
      if (addedText.trim() === "") return SHAPE_UNAVAILABLE; // cannot verify → refuse
      const paths = permissionGateInputs(e, canonical).flatMap((i) =>
        typeof i.path === "string" ? [i.path] : [],
      );
      const codePath = paths.find((p) => codeExtension(p) !== "") ?? paths[0] ?? "";
      const check = shapeCheckAddedText(addedText, codeExtension(codePath));
      return check.ok ? null : (check.reason ?? SHAPE_HINT);
    }
    if (canonical === "undo_last_change") return SHAPE_UNDO;
    if (canonical === "copy" || canonical === "move") {
      const serialized = JSON.stringify({ metadata: e.metadata ?? {}, resources: resourcesOf(e) });
      if (!CODE_FILE_RE.test(serialized)) return null;
      return `${SHAPE_HINT} (Blocked: ${canonical} on a code file — restructure via level change if you decide so.)`;
    }
    return null;
  } catch {
    return null;
  }
}

export interface GatePermissionOptions {
  cwd: string;
  pkgDir: string;
  now: number;
  level: number;
  isOff: (sid: string) => boolean;
  /** Phase 6: builder child sessions bypass the learning gate. */
  isBuilderSession?: (sid: string) => boolean;
}

/** Same rule as gate.ts `decideInner`: read-only or every mutating target exempt. */
function bashAllowsWithoutBudget(command: string, opts: GatePermissionOptions): boolean {
  const analysis = analyzeBashCommand(command);
  if (!analysis.mutating) return true;
  return (
    analysis.mutatingSegments.length > 0 &&
    analysis.mutatingSegments.every(
      (targets) => targets.length > 0 && targets.every((t) => isPathExempt(t, opts.cwd, opts.pkgDir)),
    )
  );
}

/**
 * Gate decision over every target. At most one `decide` call, so one event
 * consumes at most one budget unit even when it carries many resources.
 */
function gateTargetReason(
  state: GateState,
  canonical: string,
  e: PermissionEvaluationLike,
  opts: GatePermissionOptions,
): string | null {
  const inputs = permissionGateInputs(e, canonical);
  if (canonical === "bash") {
    const commands = inputs.flatMap((i) => (typeof i.command === "string" ? [i.command] : []));
    const inspectable = commands.filter((c) => c.trim() !== "");
    if (inspectable.length === 0) return SHELL_UNINSPECTABLE;
    const mutating = inspectable.find((c) => !bashAllowsWithoutBudget(c, opts));
    if (mutating === undefined) return null;
    const decision = decide(state, "bash", { command: mutating }, opts);
    return decision.block ? decision.reason : null;
  }

  const paths = inputs.flatMap((i) => (typeof i.path === "string" ? [i.path] : []));
  if (paths.length > 0 && paths.every((p) => isPathExempt(p, opts.cwd, opts.pkgDir))) return null;
  const mutatingPath = paths.find((p) => !isPathExempt(p, opts.cwd, opts.pkgDir));
  const decision = decide(state, canonical, mutatingPath === undefined ? {} : { path: mutatingPath }, opts);
  return decision.block ? decision.reason : null;
}

/**
 * Deny reason for a permission evaluation, or null to leave `effect` untouched.
 * Order: off → audit/dial → gate disabled → canonical action → level
 * shape-check → gate decide.
 *
 * `effect === "deny"` returns null immediately: the event is already denied and
 * no budget is consumed. `effect === "ask"` is still evaluated (the gate may
 * upgrade the ask to a deny); an allowed mutation consumes one budget unit.
 */
export function gatePermissionReason(
  state: GateState,
  e: PermissionEvaluationLike,
  opts: GatePermissionOptions,
): string | null {
  try {
    if (!state || !opts) return null;
    if (!e || typeof e !== "object") return null;
    if (e.effect === "deny") return null;
    const sid = typeof e.sessionID === "string" ? e.sessionID : "";
    if (opts.isOff(sid)) return null;
    if (typeof opts.isBuilderSession === "function" && opts.isBuilderSession(sid)) return null;
    if (!state.enabled) return null;
    const canonical = canonicalGateToolForPermission(e);
    if (canonical === null) return null;
    const shapeReason = shapeCheckForPermission(e, canonical, opts.level);
    if (shapeReason !== null) return shapeReason;
    return gateTargetReason(state, canonical, e, opts);
  } catch {
    return null;
  }
}
