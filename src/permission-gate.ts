/**
 * compagnon — Phase 4 permission gate glue (OpenCode `permission.evaluate`).
 *
 * Pure gate.ts owns the decision; dial.ts owns the level 3+ shape-check. This
 * module only translates an OpenCode `PermissionEvaluation` into the tool name
 * and input those bricks understand, and composes them in the documented
 * order: the level shape-check runs FIRST (a level refusal must not consume an
 * approval budget), then `decide()`.
 *
 * Invariants:
 * - deny-only: the caller sets `effect = "deny"` only when this module returns
 *   a reason. Nothing here ever returns/allows/writes `effect`.
 * - no throw: every entry point catches internal errors and returns null
 *   (fail-open) or an explicit deny reason.
 * - no invented fields: `permissionGateInput` copies real strings from
 *   `metadata` / `resources` and never fabricates a path or command.
 * - shape-check fail-open for text edits without an added-text channel: the
 *   permission payload does not guarantee `content`/`text`/`edits`; the gate
 *   still applies.
 */

import {
  decide,
  isBashMutating,
  type GateState,
} from "./gate.ts";
import { shapeCheckAddedText } from "./dial.ts";

/** Minimal structural subset of `PermissionEvaluation` used here. */
export interface PermissionEvaluationLike {
  readonly sessionID: string;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  readonly metadata?: Record<string, unknown>;
}

/** pi-compagnon `extensions/index.ts:182` — scripts and build files count. */
const CODE_FILE_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|pyi|go|rs|java|rb|cs|c|h|cpp|hpp|swift|kt|sql|php|sh|bash|zsh|ksh|fish|ps1|psm1|mk|cmake)(?=[\s"'`>|;),}]|$)|(?:^|[\s"'`>|;),}])(?:makefile|gnumakefile|justfile|cmakelists\.txt|\.envrc)(?=[\s"'`>|;),}]|$)/i;

/** pi-compagnon `extensions/index.ts:183-184`. */
const SHAPE_HINT =
  "Level 3+: function bodies are yours to write — I provide skeletons, signatures and hints (ask for the hint ladder L0–L4). Change the dial with /compagnon level <0-5> if you want me to write them.";

const SHAPE_SHELL = `${SHAPE_HINT} (Blocked: shell command writes code — use write/edit for code files, or /compagnon level if this is your decision.)`;
const SHAPE_UNDO = `${SHAPE_HINT} (Blocked: undo could restore reserved code — use /compagnon level or git yourself.)`;

/** Text-writing canonicals: `write`/`patch` map to `edit`; hashline tools keep their name. */
const TEXT_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "replace", "replace_match", "insert"]);

/** OpenCode permission action → gate tool name; null = not gated (fail-open). */
const CANONICAL_TOOLS: Readonly<Record<string, string>> = {
  shell: "bash",
  bash: "bash",
  powershell: "bash",
  patch: "edit",
  write: "edit",
  edit: "edit",
  replace: "replace",
  replace_match: "replace_match",
  insert: "insert",
  copy: "copy",
  move: "move",
  undo_last_change: "undo_last_change",
};

export function canonicalGateTool(action: string): string | null {
  if (typeof action !== "string") return null;
  return CANONICAL_TOOLS[action.trim().toLowerCase()] ?? null;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const s = stringValue(value);
    if (s !== undefined) return s;
  }
  return undefined;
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

/** Real string fields only: `path` for file tools, `command` for bash. */
export function permissionGateInput(
  e: PermissionEvaluationLike,
  canonical: string,
): { path?: string; command?: string } {
  try {
    const md = metadataOf(e);
    const resource = firstString(resourcesOf(e)[0]);
    if (canonical === "bash") {
      const command = firstString(md.command, md.cmd) ?? resource;
      return command === undefined ? {} : { command };
    }
    const path = firstString(md.path, md.filePath, md.file) ?? resource;
    return path === undefined ? {} : { path };
  } catch {
    return {};
  }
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
      if (edit !== null && typeof edit === "object") {
        const e = edit as Record<string, unknown>;
        push(e.newText);
        push(e.text);
      }
    }
  }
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
    if (canonical === "bash") {
      const command = permissionGateInput(e, "bash").command;
      if (command === undefined || command.trim() === "") return null;
      return isBashMutating(command) && CODE_FILE_RE.test(command) ? SHAPE_SHELL : null;
    }
    if (TEXT_WRITE_TOOLS.has(canonical)) {
      const addedText = collectAddedText(metadataOf(e));
      if (addedText.trim() === "") return null; // documented fail-open: payload may omit added text
      const check = shapeCheckAddedText(addedText, codeExtension(permissionGateInput(e, canonical).path ?? ""));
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

/**
 * Deny reason for a permission evaluation, or null to leave `effect` untouched.
 * Order: off → gate disabled → gated action → level shape-check → gate decide.
 */
export function gatePermissionReason(
  state: GateState,
  e: PermissionEvaluationLike,
  opts: GatePermissionOptions,
): string | null {
  try {
    if (!state || !opts) return null;
    const sid = typeof e?.sessionID === "string" ? e.sessionID : "";
    if (opts.isOff(sid)) return null;
    if (typeof opts.isBuilderSession === "function" && opts.isBuilderSession(sid)) return null;
    if (!state.enabled) return null;
    const canonical = canonicalGateTool(e.action);
    if (canonical === null) return null;
    const shapeReason = shapeCheckForPermission(e, canonical, opts.level);
    if (shapeReason !== null) return shapeReason;
    const decision = decide(state, canonical, permissionGateInput(e, canonical), {
      cwd: opts.cwd,
      pkgDir: opts.pkgDir,
      now: opts.now,
    });
    return decision.block ? decision.reason : null;
  } catch {
    return null;
  }
}
