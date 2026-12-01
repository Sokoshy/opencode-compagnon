/**
 * Builder worktree core — a throwaway mirror of the dirty main tree.
 *
 * createBuilderWorktree() asks the plugin worktree API for a worktree at
 * HEAD, mirrors the main tree's uncommitted state into it (tracked patch
 * via `git diff HEAD --binary`, untracked copies), commits a temporary
 * baseline, and returns a handle: diff the builder's work against that
 * baseline, apply the patch back to the main tree, remove the worktree.
 * Nothing on the public path throws: every failure becomes null / false /
 * { ok:false }.
 *
 * WorktreeDeps.worktree is the real `ctx.worktree` (client API): create and
 * remove are project-scoped (`projectID`, source directory via `from`,
 * destination as a parent directory plus a generated `name`). `projectID`
 * is optional only so definition-shaped dependencies
 * ({ sourceDirectory, directory, branch }) keep working — with the real
 * ctx.worktree, pass ctx.location.project.id.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { Plugin } from "@opencode/plugin";

const EXEC_TIMEOUT_MS = 30_000;
const EXEC_MAX_BUFFER = 10 * 1024 * 1024;
const MAX_APPLY_ERROR_CHARS = 500;

export interface WorktreeExecResult {
  stdout: string | Buffer;
  stderr?: string | Buffer;
}

export type WorktreeExec = (
  command: string,
  args: string[],
  options?: { cwd?: string; input?: string | Buffer; timeout?: number },
) => WorktreeExecResult;

export interface WorktreeDeps {
  worktree: Pick<Plugin.Context["worktree"], "create" | "remove">;
  /**
   * Project id for the real ctx.worktree API, whose create/remove are
   * project-scoped. Without it the worktree-definition shape
   * ({ sourceDirectory, directory, branch }) is sent instead.
   */
  projectID?: string;
  cwd: string;
  exec?: WorktreeExec;
  now?: () => number;
}

export interface WorktreeHandle {
  directory: string;
  baseline: string;
  /** Patch binaire des changements depuis la baseline. */
  diff(): Promise<string>;
  /** Vrai si le worktree a des changements depuis la baseline. */
  hasChanges(): Promise<boolean>;
  /** Applique le patch au tree principal. Ne throw jamais. */
  apply(): Promise<{ ok: boolean; error?: string }>;
  /** Supprime le worktree ; force par défaut. Ne throw jamais. */
  remove(force?: boolean): Promise<void>;
}

/** Default exec: execFileSync only — no shell, no command concatenation. */
function defaultExec(
  command: string,
  args: string[],
  options: { cwd?: string; input?: string | Buffer; timeout?: number } = {},
): WorktreeExecResult {
  const stdout = execFileSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: "buffer",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeout ?? EXEC_TIMEOUT_MS,
    maxBuffer: EXEC_MAX_BUFFER,
  });
  return { stdout };
}

function asText(value: string | Buffer): string {
  return typeof value === "string" ? value : value.toString("utf8");
}

function errorText(error: unknown): string {
  if (error !== null && typeof error === "object") {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim() !== "") return stderr;
    if (Buffer.isBuffer(stderr) && stderr.toString("utf8").trim() !== "") return stderr.toString("utf8");
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(error);
}

/** Last 8 chars of the sanitized sid keep directory names short and safe. */
function shortSid(sid: string): string {
  return sid.replace(/[^a-zA-Z0-9-]/g, "").slice(-8) || "session";
}

type CreateInput = Parameters<WorktreeDeps["worktree"]["create"]>[0];
type RemoveInput = Parameters<WorktreeDeps["worktree"]["remove"]>[0];

function createInput(deps: WorktreeDeps, target: string, root: string): CreateInput {
  if (deps.projectID !== undefined && deps.projectID !== "") {
    // Real ctx.worktree: project-scoped; `directory` is a parent directory,
    // the server appends `name` (with a collision suffix) to it.
    return {
      projectID: deps.projectID,
      from: root,
      directory: path.dirname(target),
      name: path.basename(target),
      branch: "HEAD",
    };
  }
  // Worktree-definition shape ({ sourceDirectory, directory, branch }): not
  // part of the client API types, hence the cast.
  return {
    sourceDirectory: root,
    directory: target,
    branch: "HEAD",
  } as unknown as CreateInput;
}

function removeInput(deps: WorktreeDeps, directory: string, force: boolean): RemoveInput {
  if (deps.projectID !== undefined && deps.projectID !== "") {
    return { projectID: deps.projectID, directory, force };
  }
  return { directory, force } as unknown as RemoveInput;
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** A symlink is dangerous when its target resolves outside the main tree. */
function isDangerousLink(main: string, source: string): boolean {
  try {
    if (!fs.lstatSync(source).isSymbolicLink()) return false;
    const target = fs.readlinkSync(source);
    return !isInside(main, path.resolve(path.dirname(source), target));
  } catch {
    return true; // unreadable or vanished: refuse rather than copy blindly
  }
}

/** Copy untracked entries into the worktree, refusing unsafe paths and links. */
function copyUntracked(main: string, directory: string, listing: string): void {
  for (const entry of listing.split("\0")) {
    if (entry === "") continue;
    const rel = entry.replace(/[/\\]+$/, "");
    if (rel === "" || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) continue;
    const source = path.join(main, rel);
    if (isDangerousLink(main, source)) continue;
    const destination = path.join(directory, rel);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true, force: true });
  }
}

/** Worktree diff vs the baseline as raw bytes; null when git fails. */
function worktreePatch(exec: WorktreeExec, directory: string, baseline: string): Buffer | null {
  try {
    exec("git", ["-C", directory, "add", "-A"], { cwd: directory });
    const out = exec("git", ["-C", directory, "diff", "--binary", baseline], { cwd: directory }).stdout;
    return Buffer.isBuffer(out) ? out : Buffer.from(out, "utf8");
  } catch {
    return null;
  }
}

async function removeWorktree(deps: WorktreeDeps, directory: string, force: boolean): Promise<void> {
  try {
    await deps.worktree.remove(removeInput(deps, directory, force));
  } catch (error) {
    // Best effort; leave a trace for a possible orphan (/tmp + .git/worktrees).
    console.warn("[compagnon] worktree remove failed:", errorText(error).slice(0, 200));
  }
}

function makeHandle(
  deps: WorktreeDeps,
  directory: string,
  baseline: string,
  root: string,
): WorktreeHandle {
  const exec = deps.exec ?? defaultExec;
  return {
    directory,
    baseline,
    diff: async () => asText(worktreePatch(exec, directory, baseline) ?? Buffer.alloc(0)),
    hasChanges: async () => {
      try {
        if (asText(exec("git", ["-C", directory, "status", "--porcelain"], { cwd: directory }).stdout).trim() !== "") {
          return true;
        }
        // A builder commit would leave porcelain empty; compare the baseline too.
        const count = asText(
          exec("git", ["-C", directory, "rev-list", "--count", `${baseline}..HEAD`], { cwd: directory }).stdout,
        ).trim();
        return count !== "" && count !== "0";
      } catch {
        return false;
      }
    },
    apply: async () => {
      const patch = worktreePatch(exec, directory, baseline);
      if (patch === null) return { ok: false, error: "worktree diff failed" };
      if (patch.length === 0) return { ok: true };
      try {
        exec("git", ["-C", root, "apply", "--binary"], { cwd: root, input: patch });
        return { ok: true };
      } catch (error) {
        return { ok: false, error: errorText(error).slice(0, MAX_APPLY_ERROR_CHARS) };
      }
    },
    remove: (force = true) => removeWorktree(deps, directory, force),
  };
}

export async function createBuilderWorktree(
  deps: WorktreeDeps,
  input: { sid: string },
): Promise<WorktreeHandle | null> {
  let directory = "";
  try {
    const sid = typeof input?.sid === "string" ? input.sid : "";
    if (sid === "") return null;
    if (typeof deps?.cwd !== "string" || deps.cwd === "") return null;
    const exec = deps.exec ?? defaultExec;
    const now = deps.now?.() ?? Date.now();
    const target = path.join(os.tmpdir(), "compagnon-worktrees", `builder-${shortSid(sid)}-${now}`);

    // Apply from the git root, not from a possible subdirectory: `git apply`
    // run inside a subdirectory silently ignores patches outside it.
    const root = asText(
      exec("git", ["-C", deps.cwd, "rev-parse", "--show-toplevel"], { cwd: deps.cwd }).stdout,
    ).trim();
    if (root === "") return null;

    fs.mkdirSync(path.dirname(target), { recursive: true });
    const created = await deps.worktree.create(createInput(deps, target, root));
    const createdDirectory =
      created === null || typeof created !== "object"
        ? undefined
        : (created as { directory?: unknown }).directory;
    if (typeof createdDirectory !== "string" || createdDirectory === "") return null;
    directory = createdDirectory;

    // Mirror of the dirty main tree: tracked patch, untracked copies, then a
    // temporary baseline commit everything is diffed against.
    const patch = exec("git", ["-C", root, "diff", "HEAD", "--binary"], { cwd: root });
    const untracked = exec("git", ["-C", root, "ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: root,
    });
    copyUntracked(root, directory, asText(untracked.stdout));
    if (patch.stdout.length > 0) {
      exec("git", ["-C", directory, "apply", "--binary"], { cwd: directory, input: patch.stdout });
    }
    exec("git", ["-C", directory, "add", "-A"], { cwd: directory });
    // --allow-empty: a clean main tree still needs a baseline commit to diff
    // against. --no-verify: the disposable baseline must not run repo hooks.
    exec(
      "git",
      [
        "-C",
        directory,
        "commit",
        "-m",
        "compagnon baseline",
        "--no-gpg-sign",
        "--no-verify",
        "--allow-empty",
      ],
      { cwd: directory },
    );
    const baseline = asText(exec("git", ["-C", directory, "rev-parse", "HEAD"], { cwd: directory }).stdout).trim();
    if (baseline === "") throw new Error("no baseline revision");
    return makeHandle(deps, directory, baseline, root);
  } catch {
    if (directory !== "") await removeWorktree(deps, directory, true);
    return null;
  }
}
