/**
 * learner profile mode line — `/compagnon pause|resume` (Phase 8 coherence).
 *
 * Port of pi's `setLearningModeLine`: replace an existing `Learning mode:`
 * line or insert one near the top of profile.md. Never follows symlinks,
 * bounded read, no throw.
 */

import fs from "node:fs";

import { isRegularFileSync } from "./build-log.ts";

export type LearningMode = "paused" | "active";

/** Set/replace `Learning mode: <mode>` in a regular profile.md. */
export function setLearningModeLine(profilePath: string, mode: LearningMode): boolean {
  try {
    if (!isRegularFileSync(profilePath)) return false; // no write-through symlinks
    if (fs.statSync(profilePath).size > 1024 * 1024) return false; // bounded read
    const text = fs.readFileSync(profilePath, "utf8");
    const line = `Learning mode: ${mode}`;
    const re = /^Learning mode:.*$/im;
    if (re.test(text)) {
      fs.writeFileSync(profilePath, text.replace(re, line), "utf8");
      return true;
    }
    const lines = text.split("\n");
    const insertAt = Math.min(lines.length, 3);
    lines.splice(insertAt, 0, line, "");
    fs.writeFileSync(profilePath, lines.join("\n"), "utf8");
    return true;
  } catch {
    return false;
  }
}
