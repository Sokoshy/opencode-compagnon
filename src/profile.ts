/**
 * learner profile mode line — `/compagnon pause|resume` (Phase 8 coherence).
 *
 * Port of pi's `setLearningModeLine`: replace every existing `Learning mode:`
 * line or insert one near the top of profile.md. Never follows symlinks,
 * bounded read, strict UTF-8, atomic rewrite, no throw.
 */

import fs from "node:fs";

import {
  isRegularFileSync,
  readUtf8Strict,
  writeFileAtomicSync,
} from "./build-log.ts";

export type LearningMode = "paused" | "active";

/**
 * Set/replace `Learning mode: <mode>` in a regular profile.md.
 *
 * Every occurrence is rewritten: `profileIsActive` refuses the whole profile
 * as soon as one line says `paused`, so replacing only the first would leave
 * `resume` without effect.
 */
export function setLearningModeLine(profilePath: string, mode: LearningMode): boolean {
  try {
    if (!isRegularFileSync(profilePath)) return false; // no write-through symlinks
    if (fs.statSync(profilePath).size > 1024 * 1024) return false; // bounded read
    const text = readUtf8Strict(profilePath);
    if (text === null) return false; // undecodable: leave the learner's bytes alone
    const line = `Learning mode: ${mode}`;
    const re = /^Learning mode:[^\r\n]*$/gim;
    if (re.test(text)) {
      return writeFileAtomicSync(profilePath, text.replace(re, line));
    }
    const lines = text.split("\n");
    const insertAt = Math.min(lines.length, 3);
    lines.splice(insertAt, 0, line, "");
    return writeFileAtomicSync(profilePath, lines.join("\n"));
  } catch {
    return false;
  }
}
