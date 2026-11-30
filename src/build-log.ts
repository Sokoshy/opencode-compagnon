/**
 * Mechanical build log for `progress.md` (Phase 5, pi-compagnon port).
 *
 * Appends the one-line `captureNote()` entry under `## Build log`, keeping the
 * newest `BUILD_LOG_MAX` bullets. The learner's semantic notes stay untouched.
 *
 * Safety:
 * - `isRegularFileSync` refuses symlinks and non-regular files (no
 *   write-through), fail-open by returning false;
 * - `appendBuildLog` never throws and never creates the file/directory: a
 *   missing or read-only `progress.md` simply skips the mechanical write;
 * - invalid UTF-8 is refused instead of being rewritten with replacement
 *   characters, and the rewrite lands through a sibling temp file + rename so
 *   a crash cannot truncate the learner's notes.
 * No LLM, no other side effect.
 */

import fs from "node:fs";
import path from "node:path";

import { mergeBuildLog } from "./capture.ts";

/** Newest bullets kept under `## Build log` (pi-compagnon). */
export const BUILD_LOG_MAX = 30;

/** True for an existing regular file that is not a symlink; false otherwise. */
export function isRegularFileSync(file: string): boolean {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Decode a file as strict UTF-8. `null` on unreadable bytes (never replacement
 * characters): rewriting a note we cannot decode would corrupt it.
 * `ignoreBOM` keeps a leading U+FEFF so re-encoding round-trips the bytes.
 */
export function readUtf8Strict(file: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      fs.readFileSync(file),
    );
  } catch {
    return null;
  }
}

/**
 * Write `data` through a sibling temp file then rename (atomic on POSIX).
 * Keeps the existing file mode; returns false instead of throwing.
 */
export function writeFileAtomicSync(file: string, data: string): boolean {
  const tmp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`,
  );
  let created = false;
  try {
    let mode = 0o600;
    try {
      mode = fs.statSync(file).mode & 0o777;
    } catch {
      // New file: keep the private default.
    }
    const fd = fs.openSync(tmp, "w", mode);
    created = true;
    try {
      fs.writeFileSync(fd, data, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    created = false;
    return true;
  } catch {
    if (created) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Best effort: the temp file is ignored by every reader.
      }
    }
    return false;
  }
}

/**
 * Append `line` under `## Build log` in `progressPath`, keeping the newest
 * `BUILD_LOG_MAX` entries. Best effort: any error is swallowed.
 */
export function appendBuildLog(progressPath: string, line: string): void {
  try {
    if (!isRegularFileSync(progressPath)) return; // no write-through symlinks
    if (fs.statSync(progressPath).size > 2 * 1024 * 1024) return; // bounded read
    const text = readUtf8Strict(progressPath);
    if (text === null) return; // undecodable: leave the learner's bytes alone
    writeFileAtomicSync(progressPath, mergeBuildLog(text, line, BUILD_LOG_MAX));
  } catch {
    // the build log never breaks the session
  }
}
