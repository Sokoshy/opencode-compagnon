/**
 * Project notes reset — a pure module.
 *
 * Faithful TypeScript port of vibe-wise `skills/reset/reset.py` (MIT,
 * Copyright (c) 2026 Noah Kim, see THIRD-PARTY-NOTICES.md), minus Python and
 * minus the CLI: preview in read-only, confirm against a fingerprint, back
 * everything up, then replace the notes atomically.
 *
 * Contract: doc/03-ETAT-APPRENANT.md §Reset (the 6 steps), doc/04-COMMANDES.md
 * (`/compagnon reset`). Constraints (doc/09-ARCHITECTURE.md): pure — `node:*`
 * built-ins plus the relative `./state.ts`; no pi import, no side effect at
 * import time.
 *
 * Guarantees (doc/03 §Reset, ported 1:1):
 * - a preview never touches a byte;
 * - a confirmation is bound to the exact state directory AND the exact note
 *   contents (SHA-256), so a stale token or a token from another project is
 *   refused before any write — "nothing is lost";
 * - a complete backup lands in `<state>/backups/reset-<ISO>-<rand>/` before
 *   the first write, and a failed backup leaves the active notes untouched;
 * - each note is replaced by a rename of a fully written `.new-<name>` file
 *   (atomic per file); a partial failure reports the backup path;
 * - the global deck (`~/.compagnon/**`), other projects and any file that is
 *   not one of the three notes are never touched, and symlinks are never
 *   followed.
 *
 * Error policy (deliberate, documented because it differs from the rest of the
 * package): the *data* paths return statuses instead of throwing — a stale or
 * missing confirmation, no notes, a failed backup, a partial replacement. But
 * a NON-REGULAR note (symlink, directory, unreadable entry) THROWS, exactly
 * like the Python reference (`snapshot()` raises ValueError): the caller
 * cannot silently reset around an entry it does not own. The `index.ts` command
 * handler wraps `snapshot()`/`reset()` in try/catch and reports the message;
 * nothing here is called on a hot path (no session start, no tool call), so a
 * throw can never block a coding session.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { discoverStateDir } from "./state.ts";

/** The three notes this module owns (doc/03). Nothing else is ever written. */
const NOTE_NAMES: readonly string[] = ["profile.md", "progress.md", "project-map.md"];

/** Sub-directory holding the reset backups (doc/03 §Reset, step 3). */
const BACKUPS_DIR_NAME = "backups";

/** Largest note read or backed up (reset is an explicit, bounded operation). */
export const MAX_NOTE_BYTES = 16 * 1024 * 1024;

/** Exclusive directory lock taken around backup + recheck + replacement. */
const RESET_LOCK_NAME = ".reset.lock";

/** A lock older than this is abandoned (a killed process cannot hold it). */
const RESET_LOCK_STALE_MS = 10 * 60 * 1000;

export interface ResetPreview {
  status: "preview" | "no_notes";
  project?: string;
  state?: string;
  files: string[];
  backupParent?: string;
  fingerprint?: string;
}

export interface ResetResult {
  status: "done" | "failed" | "no_notes" | "stale";
  backupDir?: string;
  error?: string;
}

/**
 * Fresh note contents (port of `FRESH` in reset.py, adapted to
 * skills/compagnon/state-templates.md): learning stays active, project
 * onboarding restarts from scratch (`Onboarding: incomplete` + `Onboarding
 * reset: pending` + the remaining-questions line the restore step reads), and
 * no event of the previous life survives. The global learner profile
 * (`learner.md`) is deliberately NOT part of the project reset. A new object
 * on every call: callers may mutate it.
 */
export function freshTemplates(): Record<string, string> {
  return {
    "profile.md": [
      "# Learner Profile",
      "",
      "Learning mode: active",
      "Onboarding: incomplete",
      "Onboarding reset: pending",
      "",
      "Remaining onboarding: project situation, stack familiarity, project goal, and domain.",
      "",
    ].join("\n"),
    "progress.md": "# Learning Progress\n\nNo learning events recorded yet.\n",
    "project-map.md": "# Project Map\n\nNot mapped yet. Inspect the current project.\n",
  };
}

/** `<state>/backups` — parent of every reset backup (doc/03 step 3). */
export function backupsDir(state: string): string {
  return path.join(state, BACKUPS_DIR_NAME);
}

/** `lstat` without throwing: `null` when the entry is absent or unreachable. */
function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Python `str(error)`-ish renderer for the messages mirrored from reset.py. */
function isMissing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "ENOENT";
}

/**
 * Snapshot of the project's learning notes: the state directory (discovered
 * exactly like the restore path), the bytes of the three notes that exist, and
 * a fingerprint binding identity + presence + content.
 *
 * Throws (port of `ValueError`/`OSError`) on a NON-REGULAR note: a symlink or a
 * directory where `profile.md` (etc.) should be is refused rather than read.
 * Absent notes are simply missing from `notes` (a partial state resets only
 * what exists). No state directory → `{ state: null, notes: {}, fingerprint: null }`.
 */
export function snapshot(cwd: string): {
  state: string | null;
  notes: Record<string, Buffer>;
  fingerprint: string | null;
} {
  const found = discoverStateDir(cwd);
  if (found === null) return { state: null, notes: {}, fingerprint: null };
  const state = found.dir;
  const notes: Record<string, Buffer> = {};
  for (const name of NOTE_NAMES) {
    const file = path.join(state, name);
    let entry: fs.Stats;
    try {
      entry = fs.lstatSync(file);
    } catch (error) {
      if (isMissing(error)) continue; // absent : rien à sauvegarder pour ce fichier
      throw new Error(`Refusing to reset unreadable note: ${file} (${errorMessage(error)})`);
    }
    if (!entry.isFile()) throw new Error("Refusing to reset non-regular note: " + file);
    // Bounded read: a sparse or giant note must not be slurped into memory.
    if (entry.size > MAX_NOTE_BYTES) {
      throw new Error(
        `Refusing to reset oversized note: ${file} (${entry.size} bytes > ${MAX_NOTE_BYTES})`,
      );
    }
    notes[name] = fs.readFileSync(file);
  }
  // Identity, presence and content: a confirmation cannot drift to another
  // project, nor silently discard notes updated by another session.
  const digest = crypto.createHash("sha256");
  digest.update(Buffer.from(state, "utf8"));
  for (const name of NOTE_NAMES) {
    const data = notes[name];
    const token = JSON.stringify([name, data === undefined ? null : data.toString("hex")]);
    digest.update(Buffer.from(token, "utf8"));
  }
  return { state, notes, fingerprint: digest.digest("hex") };
}

/** Absolute, existing project directory (reset.py: `absolute` + `is_dir`). */
function resolveProject(cwd: string): string {
  const message = "Use an existing absolute project working directory.";
  if (typeof cwd !== "string" || cwd.trim() === "" || !path.isAbsolute(cwd)) throw new Error(message);
  let entry: fs.Stats;
  try {
    entry = fs.statSync(cwd);
  } catch {
    throw new Error(message);
  }
  if (!entry.isDirectory()) throw new Error(message);
  try {
    return fs.realpathSync(cwd);
  } catch {
    throw new Error(message);
  }
}

/** `reset-20261128T120000Z-` + randomness (reset.py: mkdtemp with that prefix). */
function backupName(now: Date): string {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const random = crypto.randomBytes(4).toString("hex");
  return `reset-${iso}-${random}`;
}

/** Atomic-create the backup directory (`mkdtemp` equivalent): 0700, never reusing one. */
function makeBackupDir(parent: string): string {
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = path.join(parent, backupName(new Date()));
    try {
      fs.mkdirSync(candidate, { mode: 0o700 });
      return candidate;
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`Could not create a fresh backup directory in ${parent}`);
}

/** Write a file with a path (testable) and flush it to disk before returning. */
function writeFileSynced(file: string, data: string | Buffer): void {
  fs.writeFileSync(file, data, { mode: 0o600 });
  const fd = fs.openSync(file, "r+");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Flush a directory entry so a crash cannot lose the backup's names. Best effort. */
function fsyncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch {
    // Some filesystems refuse to fsync a directory: the files are already flushed.
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // closing a directory fd never matters to the caller
      }
    }
  }
}

/**
 * Exclusive lock under the state directory. `mkdir` is atomic on every
 * POSIX filesystem, so two resets cannot both reach the replacement step.
 * A stale lock (killed process) is discarded after RESET_LOCK_STALE_MS.
 */
function takeResetLock(state: string): string | null {
  const lock = path.join(state, RESET_LOCK_NAME);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      return lock;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") return null;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs <= RESET_LOCK_STALE_MS) return null;
        fs.rmdirSync(lock);
      } catch {
        return null; // lock vanished or cannot be inspected: do not guess
      }
    }
  }
  return null;
}

function releaseResetLock(lock: string | null): void {
  if (lock === null) return;
  try {
    fs.rmdirSync(lock);
  } catch {
    // Best effort: a stale lock is discarded by the next reset.
  }
}

/** Current bytes of a still-regular note; `null` when it vanished or changed kind. */
function readNoteOrNull(file: string): Buffer | null {
  try {
    if (!fs.lstatSync(file).isFile()) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function failed(error: string, backupDir?: string): ResetResult {
  return backupDir === undefined ? { status: "failed", error } : { status: "failed", backupDir, error };
}

/**
 * Preview, then reset on an explicit confirmation (port of `reset.py`).
 *
 * - `confirmation` absent → `{ status: "preview", … }` and NOTHING is written.
 * - no notes at all → `{ status: "no_notes" }` (nothing to reset, nothing created).
 * - `confirmation` ≠ fingerprint (stale notes, other project) →
 *   `{ status: "stale" }` and NOTHING is reset.
 * - otherwise: complete backup → re-snapshot check → atomic per-file rename.
 *   A failed backup leaves the notes intact; a partial replacement keeps the
 *   complete backup and returns `{ status: "failed", backupDir }`.
 *
 * Throws only on the paths the Python reference raises on: a non-absolute or
 * non-directory cwd, and a non-regular note (see the module header).
 */
export function reset(cwd: string, confirmation?: string): ResetPreview | ResetResult {
  const project = resolveProject(cwd);
  const snap = snapshot(project);
  const names = Object.keys(snap.notes);

  if (confirmation !== undefined && confirmation !== null) {
    if (names.length === 0 || confirmation !== snap.fingerprint) {
      return {
        status: "stale",
        error: "Target or notes changed. Preview and confirm again; nothing reset.",
      };
    }
  }
  if (names.length === 0) return { status: "no_notes", files: [] };

  const state = snap.state as string;
  const fingerprint = snap.fingerprint as string;
  const backupParent = backupsDir(state);
  const preview: ResetPreview = {
    status: "preview",
    project: path.dirname(state),
    state,
    files: names,
    backupParent,
    fingerprint,
  };
  // `undefined` (and a defensive `null`) means "preview only": a reset NEVER
  // happens without an explicit token, whatever the caller passes.
  if (confirmation === undefined || confirmation === null) return preview;

  // --- One reset at a time; the lock spans backup + recheck + replacement ---
  const lock = takeResetLock(state);
  if (lock === null) {
    return failed("Another reset is in progress; nothing reset.");
  }
  try {
    // --- Refuse an unusable backup location BEFORE touching the notes -------
    try {
      const entry = lstatOrNull(backupParent);
      if (entry !== null && (entry.isSymbolicLink() || !entry.isDirectory())) {
        return failed("Backup path must be a real directory; nothing reset.");
      }
      fs.mkdirSync(backupParent, { recursive: true, mode: 0o700 });
    } catch (error) {
      return failed("Backup path is not usable; nothing reset. " + errorMessage(error));
    }

    let backup: string;
    try {
      backup = makeBackupDir(backupParent);
    } catch (error) {
      return failed(`Backup could not be created in ${backupParent}; nothing reset. ${errorMessage(error)}`);
    }
    // Flush the new `reset-*` entry so a crash cannot lose the backup's name.
    fsyncDir(backupParent);

    try {
      // 1. Every original, byte for byte.
      for (const [name, data] of Object.entries(snap.notes)) {
        writeFileSynced(path.join(backup, name), data);
      }
      // 2. Every replacement, fully written and flushed OUTSIDE the active state.
      const templates = freshTemplates();
      for (const [name, text] of Object.entries(templates)) {
        writeFileSynced(path.join(backup, `.new-${name}`), text);
      }
      fsyncDir(backup);

      // 3. Re-read every note right before replacing: another session may have
      //    touched one while the backup was being written.
      for (const name of NOTE_NAMES) {
        const original = snap.notes[name];
        const current = readNoteOrNull(path.join(state, name));
        const unchanged =
          original === undefined
            ? current === null
            : current !== null && current.equals(original);
        if (!unchanged) {
          throw new Error("Notes changed during backup; active notes were not reset.");
        }
      }

      // 4. Atomic replacement, one note at a time.
      for (const name of NOTE_NAMES) {
        fs.renameSync(path.join(backup, `.new-${name}`), path.join(state, name));
      }
      fsyncDir(state);
    } catch (error) {
      return failed(
        `Reset did not complete. Backup location: ${backup}. ` +
          `Check active notes before continuing. ${errorMessage(error)}`,
        backup,
      );
    }
    return { status: "done", backupDir: backup };
  } finally {
    releaseResetLock(lock);
  }
}
