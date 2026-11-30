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
 *   missing or read-only `progress.md` simply skips the mechanical write.
 * No LLM, no other side effect.
 */

import fs from "node:fs";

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
 * Append `line` under `## Build log` in `progressPath`, keeping the newest
 * `BUILD_LOG_MAX` entries. Best effort: any error is swallowed.
 */
export function appendBuildLog(progressPath: string, line: string): void {
  try {
    if (!isRegularFileSync(progressPath)) return; // no write-through symlinks
    if (fs.statSync(progressPath).size > 2 * 1024 * 1024) return; // bounded read
    const text = fs.readFileSync(progressPath, "utf8");
    fs.writeFileSync(progressPath, mergeBuildLog(text, line, BUILD_LOG_MAX), "utf8");
  } catch {
    // the build log never breaks the session
  }
}
