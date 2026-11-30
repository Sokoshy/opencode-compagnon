/**
 * State discovery for pi-compagnon — a pure module.
 *
 * Faithful TypeScript port of the vibe-wise `hooks/session_start.py` logic
 * (MIT, Copyright (c) 2026 Noah Kim, see THIRD-PARTY-NOTICES.md):
 * find the learner's notes directory without ever crossing a Git project
 * boundary, and decide whether the profile turns learning on.
 *
 * Contract: doc/03-ETAT-APPRENANT.md (§Discovery, §Restore).
 * Constraints (doc/09): pure — `node:*` built-ins only, no pi/TypeBox import,
 * no side effect, and never throws to the caller. Learning must never prevent
 * a coding session from starting (doc/00, doc/10).
 */

import fs from "node:fs";
import path from "node:path";

/** New state directory name, preferred at a given level. */
export const STATE_DIR_NAME = ".compagnon";
/** Legacy state directory name (vibe-wise); used in place, never migrated. */
export const LEGACY_STATE_DIR_NAME = ".sensible-vibes";

/** The state directory names to try, most preferred first. */
export const STATE_DIR_NAMES: readonly string[] = [STATE_DIR_NAME, LEGACY_STATE_DIR_NAME];

export interface StateDirInfo {
  /** Absolute path of the state directory (`.compagnon/` or `.sensible-vibes/`). */
  dir: string;
  /** `true` for legacy `.sensible-vibes/`, `false` for `.compagnon/`. */
  legacy: boolean;
}

/** Profile line that pauses learning; full-line, case-insensitive (port of `profile_is_active`). */
const PAUSED_LINE = /^Learning mode:\s*paused\s*$/i;

/** Heading of a pending-decision section (decisions.md D6: any title starting with `Pending`). */
const PENDING_HEADING = /^##\s+Pending/i;

/**
 * Split text the way Python's universal-newline text mode does: `\r\n`, a lone
 * `\r`, and `\n` all end a line.
 */
function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/**
 * Absolute path for `cwd`, following symlinks when the path exists (the hook
 * resolved its `cwd` before discovery). Falls back to a lexical resolve for
 * paths that do not exist yet.
 */
function baseDir(cwd: string): string {
  const resolved = path.resolve(cwd);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** `lstat` without throwing: `null` when the entry is absent or unreachable. */
function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** Python's `Path.exists() or Path.is_symlink()`: present, broken link included. */
function entryPresent(target: string): boolean {
  if (fs.existsSync(target)) return true;
  const lst = lstatOrNull(target);
  return lst !== null && lst.isSymbolicLink();
}

/** Nearest directory from `cwd` up to the filesystem root that has a `.git` entry. */
export function gitRoot(cwd: string): string | null {
  try {
    let dir = baseDir(cwd);
    for (;;) {
      // A `.git` directory (normal repository) or file (worktree / submodule).
      if (fs.existsSync(path.join(dir, ".git"))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

/**
 * Candidate directories, nearest first, bounded by the Git root (inclusive).
 * Without Git only the starting folder is considered: walking up could adopt
 * notes from an unrelated parent folder.
 */
function candidates(cwd: string, root: string | null): string[] {
  const out: string[] = [];
  let dir = cwd;
  for (;;) {
    out.push(dir);
    if (root === null || dir === root) return out;
    const parent = path.dirname(dir);
    // Defensive: cwd outside the reported root (or a dangling path) must not
    // make discovery walk past the project boundary.
    if (parent === dir) return [cwd];
    dir = parent;
  }
}

/**
 * Nearest learner-state directory within the Git boundary, or `null`.
 *
 * At each level `.compagnon/` is tried before legacy `.sensible-vibes/`. The
 * first level that holds either name stops the search even when that entry is
 * unusable: falling back to a parent could silently load another project's
 * learner profile. A symlinked state directory is refused (doc/03 §4).
 */
export function discoverStateDir(cwd: string): StateDirInfo | null {
  try {
    const start = baseDir(cwd);
    const root = gitRoot(start);
    for (const directory of candidates(start, root)) {
      for (const name of STATE_DIR_NAMES) {
        const state = path.join(directory, name);
        if (!entryPresent(state)) continue;
        const lst = lstatOrNull(state);
        if (lst === null || lst.isSymbolicLink() || !lst.isDirectory()) return null;
        return { dir: state, legacy: name === LEGACY_STATE_DIR_NAME };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Is the learner profile active? Port of `profile_is_active`:
 * symlink, non-file, unreadable, invalid UTF-8, or empty → inactive; a
 * `Learning mode: paused` line anywhere in the file → inactive. Profiles
 * written before the mode line existed restore when they hold any content.
 */
export function profileIsActive(profilePath: string): boolean {
  try {
    const lst = fs.lstatSync(profilePath);
    if (lst.isSymbolicLink()) return false;
    const stat = fs.statSync(profilePath);
    if (!stat.isFile()) return false;
    // Audit release M4: bounded read — a giant profile is not an active one.
    if (stat.size > 1024 * 1024) return false;
    const bytes = fs.readFileSync(profilePath);
    // Fatal decoding, like Python's strict `encoding="utf-8"` text mode:
    // undecodable bytes are not evidence of active learning. `ignoreBOM` keeps
    // a leading U+FEFF (Python does not strip it either).
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    let hasContent = false;
    // Scan the whole file: a paused marker can appear after a long profile.
    for (const line of splitLines(text)) {
      if (line.trim() !== "") hasContent = true;
      if (PAUSED_LINE.test(line)) return false;
    }
    return hasContent;
  } catch {
    return false;
  }
}

/**
 * Where to create fresh state: `.compagnon/` at the Git root, or in `cwd`
 * without Git (doc/03, SKILL.md §Locate state).
 */
export function defaultStateDir(cwd: string): string {
  const start = baseDir(cwd);
  const root = gitRoot(start);
  return path.join(root === null ? start : root, STATE_DIR_NAME);
}

/**
 * Does `progress.md` hold a pending-decision section? True for any heading
 * whose title starts with `Pending` (case-insensitive), e.g. the template's
 * exact `## Pending decision` (decisions.md D6). Missing or unreadable → false.
 */
export function hasPendingDecision(progressPath: string): boolean {
  try {
    // Audit release M4: bounded read — a giant progress file has no heading.
    if (fs.statSync(progressPath).size > 2 * 1024 * 1024) return false;
    const bytes = fs.readFileSync(progressPath);
    // Lenient decoding here: a heading is ASCII, and a stray invalid byte must
    // not hide a pending decision that still awaits an answer.
    const text = new TextDecoder("utf-8").decode(bytes);
    return splitLines(text).some((line) => PENDING_HEADING.test(line));
  } catch {
    return false;
  }
}
