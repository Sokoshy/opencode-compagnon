/**
 * Reset — port of vibe-wise `tests/test_reset.py` (MIT, Copyright (c) 2026
 * Noah Kim) to the pure module `extensions/reset.ts`.
 *
 * The Python suite drives the CLI as a subprocess and patches `Path.write_bytes`
 * / `os.replace`; here the module is called directly and the failure paths are
 * injected by patching `node:fs` (same three cases: backup write, atomic
 * replace, symlinked backup directory).
 *
 * The 15 cases (doc/03-ETAT-APPRENANT.md §Reset):
 *  1. preview + cancel touch nothing
 *  2. reset backs up only the notes and restarts onboarding
 *  3. nested directory + legacy state
 *  4. `.compagnon` preferred, legacy untouched
 *  5. nearest state; worktree / nested repo boundaries
 *  6. without git, the parent's notes are never reset
 *  7. no state / empty state create nothing
 *  8. partial state + repeated resets preserve each backup
 *  9. a stale confirmation is rejected before any write
 * 10. a confirmation cannot target another project
 * 11. a symlinked state is not followed
 * 12. non-regular notes are rejected
 * 13. a symlinked backup directory is rejected before any change
 * 14. a failed backup does not modify the active notes
 * 15. a failed replacement keeps the complete backup and reports the failure
 *
 * Run: `node --test tests/reset.test.ts`
 */

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_NOTE_BYTES,
  backupsDir,
  freshTemplates,
  reset,
  snapshot,
} from "../src/reset.ts";
import type { ResetPreview, ResetResult } from "../src/reset.ts";
import { profileIsActive } from "../src/state.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Fresh temp root (realpath, so `/tmp` vs `/private/tmp` never bites). */
function tempRoot(t: TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-reset-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A learning project: the directory plus a `.git` marker (folder or worktree file). */
function project(root: string, name = "project with spaces", git: "dir" | "file" | null = "dir"): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  if (git === "dir") fs.mkdirSync(path.join(dir, ".git"));
  else if (git === "file") fs.writeFileSync(path.join(dir, ".git"), "gitdir: /another/repo/.git/worktrees/test");
  return dir;
}

/** The three notes with recognisable content, as in the Python suite. */
const NOTE_BYTES: Record<string, string> = {
  "profile.md": "Learning mode: paused\nOnboarding: complete\nAdvanced\n",
  "progress.md": "## Pending decision\nAwaiting implementation approval\n",
  "project-map.md": "# Project Map\nCLI -> service -> SQLite\n",
};

function writeNotes(state: string): Record<string, Buffer> {
  fs.mkdirSync(state, { recursive: true });
  const originals: Record<string, Buffer> = {};
  for (const [name, text] of Object.entries(NOTE_BYTES)) {
    originals[name] = Buffer.from(text);
    fs.writeFileSync(path.join(state, name), originals[name]);
  }
  return originals;
}

function assertOriginals(dir: string, originals: Record<string, Buffer>): void {
  for (const [name, data] of Object.entries(originals)) {
    assert.deepEqual(fs.readFileSync(path.join(dir, name)), data, `${name} in ${dir}`);
  }
}

/** A preview always carries `files`; a result never does. */
function asPreview(result: ResetPreview | ResetResult): ResetPreview {
  assert.ok("files" in result, `expected a preview, got ${JSON.stringify(result)}`);
  return result;
}

function asResult(result: ResetPreview | ResetResult): ResetResult {
  assert.ok(!("files" in result), `expected a result, got ${JSON.stringify(result)}`);
  return result;
}

/** Preview then confirm, exactly as the command handler will: preview → confirmation. */
function confirm(cwd: string): ResetResult {
  const preview = asPreview(reset(cwd));
  assert.equal(preview.status, "preview", `preview failed: ${JSON.stringify(preview)}`);
  assert.equal(typeof preview.fingerprint, "string");
  return asResult(reset(cwd, preview.fingerprint));
}

function readNote(state: string, name: string): string {
  return fs.readFileSync(path.join(state, name), "utf8");
}

/**
 * Record the path behind every fsynced descriptor (fsync only takes the fd).
 * `afterDir` runs after the real fsync, to simulate a concurrent writer.
 */
function trackFsync(afterDir?: (target: string) => void): {
  synced: string[];
  restore: () => void;
} {
  const originalOpen = fs.openSync;
  const originalFsync = fs.fsyncSync;
  const opened = new Map<number, string>();
  const synced: string[] = [];
  const patch = fs as unknown as Record<string, unknown>;
  patch.openSync = (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
    const fd = originalOpen(file, flags, mode);
    if (typeof file === "string") opened.set(fd, file);
    return fd;
  };
  patch.fsyncSync = (fd: number): void => {
    const target = opened.get(fd);
    if (target !== undefined) synced.push(target);
    originalFsync(fd);
    if (target !== undefined) afterDir?.(target);
  };
  return {
    synced,
    restore: () => {
      patch.openSync = originalOpen;
      patch.fsyncSync = originalFsync;
    },
  };
}

// ---------------------------------------------------------------------------
// Templates & snapshot
// ---------------------------------------------------------------------------

test("freshTemplates: the three notes, onboarding pending, nothing personal left", () => {
  const templates = freshTemplates();
  assert.deepEqual(Object.keys(templates).sort(), ["profile.md", "progress.md", "project-map.md"]);
  const profile = templates["profile.md"] as string;
  assert.match(profile, /^# Learner Profile/);
  assert.match(profile, /^Learning mode: active$/m);
  assert.match(profile, /^Onboarding: incomplete$/m);
  assert.match(profile, /^Onboarding reset: pending$/m);
  assert.match(profile, /^Remaining onboarding: /m);
  assert.doesNotMatch(profile, /Advanced|Beginner|Intermediate/);
  assert.match(templates["progress.md"] as string, /No learning events recorded yet/);
  assert.match(templates["project-map.md"] as string, /Not mapped yet/);
  // a fresh object each call: a caller mutating it cannot poison the next reset
  assert.notEqual(freshTemplates(), templates);
});

test("snapshot: no state → empty snapshot; notes → stable fingerprint; non-regular → throws", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  assert.deepEqual(snapshot(dir), { state: null, notes: {}, fingerprint: null });

  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);
  const first = snapshot(dir);
  assert.equal(first.state, state);
  assert.deepEqual(Object.keys(first.notes).sort(), Object.keys(originals).sort());
  assert.equal(typeof first.fingerprint, "string");
  assert.equal((first.fingerprint as string).length, 64);
  // deterministic; a content change changes it
  assert.equal(snapshot(dir).fingerprint, first.fingerprint);
  fs.writeFileSync(path.join(state, "progress.md"), "changed\n");
  assert.notEqual(snapshot(dir).fingerprint, first.fingerprint);

  fs.rmSync(path.join(state, "progress.md"));
  fs.symlinkSync(path.join(state, "profile.md"), path.join(state, "progress.md"));
  assert.throws(() => snapshot(dir), /non-regular/);
});

test("reset: backupsDir is <state>/backups and a bad cwd throws", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  writeNotes(path.join(dir, ".compagnon"));
  assert.equal(backupsDir(path.join(dir, ".compagnon")), path.join(dir, ".compagnon", "backups"));
  assert.throws(() => reset("relative/path"), /absolute/);
  assert.throws(() => reset(path.join(root, "missing")), /absolute/);
  const file = path.join(root, "file.txt");
  fs.writeFileSync(file, "x");
  assert.throws(() => reset(file), /absolute/);
});

// ---------------------------------------------------------------------------
// 1. Preview and cancel
// ---------------------------------------------------------------------------

test("1. preview and cancel leave the notes untouched", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);

  const preview = asPreview(reset(dir));
  assert.equal(preview.status, "preview");
  assert.equal(preview.state, state);
  assert.equal(preview.project, dir);
  assert.equal(preview.backupParent, backupsDir(state));
  assert.deepEqual([...(preview.files as string[])].sort(), Object.keys(originals).sort());
  assert.equal(typeof preview.fingerprint, "string");

  // Cancel means no confirmed call is ever made: preview has no side effects.
  assertOriginals(state, originals);
  assert.deepEqual(fs.readdirSync(state).sort(), Object.keys(originals).sort());
  assert.equal(fs.existsSync(backupsDir(state)), false);
});

test("1b. no confirmation at all (undefined or null) never resets", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);

  for (const confirmation of [undefined, null] as unknown[]) {
    const result = asPreview(reset(dir, confirmation as string | undefined));
    assert.equal(result.status, "preview");
  }
  assertOriginals(state, originals);
  assert.equal(fs.existsSync(backupsDir(state)), false);
});

// ---------------------------------------------------------------------------
// 2. Backup + restart onboarding
// ---------------------------------------------------------------------------

test("2. reset backs up only the notes and restarts onboarding", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);
  fs.writeFileSync(path.join(dir, "app.py"), "important source\n");
  fs.writeFileSync(path.join(state, "custom.md"), "keep this\n");

  const sibling = project(root, "another-project");
  const siblingState = path.join(sibling, ".compagnon");
  const siblingOriginals = writeNotes(siblingState);

  const result = confirm(dir);
  assert.equal(result.status, "done");
  const backup = result.backupDir as string;
  assert.equal(path.dirname(backup), backupsDir(state));
  assert.match(path.basename(backup), /^reset-\d{8}T\d{6}Z-[0-9a-f]{8}$/);
  assertOriginals(backup, originals);
  assert.deepEqual(fs.readdirSync(backup).sort(), Object.keys(originals).sort());

  // fresh notes: onboarding restarts, nothing of the previous life survives
  const profile = readNote(state, "profile.md");
  assert.match(profile, /Learning mode: active/);
  assert.match(profile, /Onboarding: incomplete/);
  assert.match(profile, /Onboarding reset: pending/);
  assert.doesNotMatch(profile, /Advanced/);
  assert.doesNotMatch(readNote(state, "progress.md"), /Pending decision/);
  assert.doesNotMatch(readNote(state, "project-map.md"), /SQLite/);

  // the restore step reads it: the profile is active again
  assert.equal(profileIsActive(path.join(state, "profile.md")), true);

  // strictly the three notes: project files, extra note files and siblings survive
  assert.equal(fs.readFileSync(path.join(dir, "app.py"), "utf8"), "important source\n");
  assert.equal(readNote(state, "custom.md"), "keep this\n");
  assertOriginals(siblingState, siblingOriginals);
  assert.ok(fs.statSync(path.join(dir, ".git")).isDirectory());
});

// ---------------------------------------------------------------------------
// 3-6. Discovery boundaries
// ---------------------------------------------------------------------------

test("3. nested directory and legacy notes", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const legacy = path.join(dir, ".sensible-vibes");
  const originals = writeNotes(legacy);
  const nested = path.join(dir, "src");
  fs.mkdirSync(nested);

  const preview = asPreview(reset(nested));
  assert.equal(preview.state, legacy);
  const result = confirm(nested);
  assert.equal(result.status, "done");
  assertOriginals(result.backupDir as string, originals);
  assert.equal(fs.existsSync(path.join(dir, ".compagnon")), false);
});

test("4. the preferred state resets without touching the legacy one", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  writeNotes(state);
  const legacy = path.join(dir, ".sensible-vibes");
  const legacyOriginals = writeNotes(legacy);

  const preview = asPreview(reset(dir));
  assert.equal(preview.state, state);
  assert.equal(confirm(dir).status, "done");
  assertOriginals(legacy, legacyOriginals);
});

test("5. nearest state wins; nested repo and worktree boundaries stop discovery", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const parentState = path.join(dir, ".compagnon");
  const parentOriginals = writeNotes(parentState);

  const nested = path.join(dir, "package");
  fs.mkdirSync(nested);
  const nestedState = path.join(nested, ".sensible-vibes");
  writeNotes(nestedState);

  assert.equal(asPreview(reset(nested)).state, nestedState);
  assert.equal(confirm(nested).status, "done");
  assertOriginals(parentState, parentOriginals);

  for (const [name, git] of [["nested-repo", "dir"], ["worktree", "file"]] as const) {
    const child = project(root, path.join(path.basename(dir), name), git);
    const preview = asPreview(reset(child));
    assert.equal(preview.status, "no_notes", `${name}: a child project must not inherit the parent state`);
    assert.deepEqual(preview.files, []);
  }
});

test("6. without git, the parent's notes are never reset", (t) => {
  const root = tempRoot(t);
  const parent = path.join(root, "documents");
  fs.mkdirSync(parent);
  const state = path.join(parent, ".compagnon");
  const originals = writeNotes(state);

  const plain = path.join(parent, "plain-project");
  fs.mkdirSync(plain);
  assert.equal(asPreview(reset(plain)).status, "no_notes");
  assertOriginals(state, originals);
});

// ---------------------------------------------------------------------------
// 7-8. Empty and partial state
// ---------------------------------------------------------------------------

test("7. no state and empty state do not create files", (t) => {
  const root = tempRoot(t);
  const dir = project(root);

  assert.equal(asPreview(reset(dir)).status, "no_notes");
  assert.deepEqual(fs.readdirSync(dir), [".git"]);

  const state = path.join(dir, ".compagnon");
  fs.mkdirSync(state);
  const preview = asPreview(reset(dir));
  assert.equal(preview.status, "no_notes");
  assert.deepEqual(preview.files, []);
  assert.deepEqual(fs.readdirSync(state), []);
  assert.equal(fs.existsSync(backupsDir(state)), false);
});

test("8. partial state and repeated resets preserve each backup", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);
  fs.rmSync(path.join(state, "progress.md"));
  fs.rmSync(path.join(state, "project-map.md"));

  const preview = asPreview(reset(dir));
  assert.deepEqual(preview.files, ["profile.md"]);

  const first = confirm(dir).backupDir as string;
  assert.deepEqual(fs.readdirSync(first), ["profile.md"]);
  assert.deepEqual(fs.readFileSync(path.join(first, "profile.md")), originals["profile.md"]);

  const second = confirm(dir).backupDir as string;
  assert.notEqual(first, second);
  assert.deepEqual(fs.readFileSync(path.join(first, "profile.md")), originals["profile.md"]);
  // the second backup holds the notes that were active before it
  assert.deepEqual(fs.readdirSync(second).sort(), ["profile.md", "progress.md", "project-map.md"]);
});

// ---------------------------------------------------------------------------
// 9-10. Confirmation binding
// ---------------------------------------------------------------------------

test("9. a stale confirmation is rejected before any write", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  writeNotes(state);

  const token = asPreview(reset(dir)).fingerprint as string;
  fs.writeFileSync(path.join(state, "progress.md"), "new understanding\n");

  const result = asResult(reset(dir, token));
  assert.equal(result.status, "stale");
  assert.match(result.error as string, /changed/i);
  assert.equal(readNote(state, "progress.md"), "new understanding\n");
  assert.equal(fs.existsSync(backupsDir(state)), false);
});

test("10. a confirmation cannot target a different project", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  writeNotes(path.join(dir, ".compagnon"));
  const token = asPreview(reset(dir)).fingerprint as string;

  const other = project(root, "another-project");
  const otherState = path.join(other, ".compagnon");
  const otherOriginals = writeNotes(otherState);

  const result = asResult(reset(other, token));
  assert.equal(result.status, "stale");
  assertOriginals(otherState, otherOriginals);
  assert.equal(fs.existsSync(backupsDir(otherState)), false);
});

// ---------------------------------------------------------------------------
// 11-13. Symlinks and non-regular entries
// ---------------------------------------------------------------------------

test("11. a symlinked state is not followed", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  const outsideOriginals = writeNotes(path.join(outside, "notes"));
  fs.symlinkSync(path.join(outside, "notes"), path.join(dir, ".compagnon"), "dir");

  const preview = asPreview(reset(dir));
  assert.equal(preview.status, "no_notes");
  assertOriginals(path.join(outside, "notes"), outsideOriginals);
});

test("12. non-regular notes are rejected", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  writeNotes(state);

  const profile = path.join(state, "profile.md");
  fs.rmSync(profile);
  fs.symlinkSync(path.join(state, "progress.md"), profile);
  assert.throws(() => reset(dir), /non-regular/);

  fs.rmSync(profile);
  fs.mkdirSync(profile);
  assert.throws(() => reset(dir), /non-regular/);
  assert.equal(fs.existsSync(backupsDir(state)), false);
});

test("13. a symlinked backup directory is rejected before the notes change", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);
  const outside = path.join(root, "outside");
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, backupsDir(state), "dir");

  const result = confirm(dir);
  assert.equal(result.status, "failed");
  assert.match(result.error as string, /Backup path/);
  assertOriginals(state, originals);
  assert.deepEqual(fs.readdirSync(outside), []);
});

// ---------------------------------------------------------------------------
// 14-15. Injected failures
// ---------------------------------------------------------------------------

test("14. a failed backup does not modify the active notes", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);

  const preview = asPreview(reset(dir));
  const originalWrite = fs.writeFileSync;
  try {
    // simulate a disk failure while writing the SECOND note of the backup
    (fs as unknown as { writeFileSync: unknown }).writeFileSync = (
      file: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions,
    ) => {
      const target = typeof file === "string" ? file : "";
      if (target.endsWith(`${path.sep}backups${path.sep}reset-`) || /[\\/]backups[\\/].*[\\/]progress\.md$/.test(target)) {
        throw new Error("simulated disk failure");
      }
      return originalWrite(file, data, options);
    };
    const result = asResult(reset(dir, preview.fingerprint as string));
    assert.equal(result.status, "failed");
    assert.match(result.error as string, /did not complete/i);
    assert.ok(result.backupDir, "the failed backup location is reported");
  } finally {
    (fs as unknown as { writeFileSync: unknown }).writeFileSync = originalWrite;
  }
  assertOriginals(state, originals);
});

test("15. a failed replacement keeps the complete backup and reports the failure", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);

  const preview = asPreview(reset(dir));
  const originalRename = fs.renameSync;
  try {
    (fs as unknown as { renameSync: unknown }).renameSync = (
      from: fs.PathLike,
      to: fs.PathLike,
    ) => {
      if (typeof to === "string" && path.basename(to) === "progress.md") {
        throw new Error("simulated write failure");
      }
      return originalRename(from, to);
    };
    const result = asResult(reset(dir, preview.fingerprint as string));
    assert.equal(result.status, "failed");
    assert.match(result.error as string, /Backup location/);
    assert.ok(result.backupDir, "the backup location is reported");
    const backups = fs.readdirSync(backupsDir(state));
    assert.equal(backups.length, 1);
    // the complete backup is preserved (the aborted `.new-*` staging files stay
    // next to it, exactly like the Python reference: only the state matters)
    const restored = fs.readdirSync(path.join(backupsDir(state), backups[0]));
    for (const name of Object.keys(originals)) {
      assert.ok(restored.includes(name), `${name} must be in the preserved backup`);
    }
    assertOriginals(path.join(backupsDir(state), backups[0]), originals);
  } finally {
    (fs as unknown as { renameSync: unknown }).renameSync = originalRename;
  }
});

// ---------------------------------------------------------------------------
// 16-19. Bounds, durability, lock and race
// ---------------------------------------------------------------------------

test("16. a note above MAX_NOTE_BYTES is refused before being read", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  writeNotes(state);
  const progress = path.join(state, "progress.md");
  // Sparse file: above the bound without allocating MAX_NOTE_BYTES in memory.
  fs.rmSync(progress);
  const fd = fs.openSync(progress, "w");
  try {
    fs.ftruncateSync(fd, MAX_NOTE_BYTES + 1);
  } finally {
    fs.closeSync(fd);
  }

  assert.throws(() => snapshot(dir), /oversized/);
  assert.throws(() => reset(dir), /oversized/);
  assert.equal(fs.statSync(progress).size, MAX_NOTE_BYTES + 1, "the note is untouched");
  assert.equal(fs.existsSync(backupsDir(state)), false);
});

test("17. the reset-* directory entry is fsynced in backups/", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  writeNotes(state);

  const tracker = trackFsync();
  let result: ResetResult | null = null;
  try {
    result = confirm(dir);
  } finally {
    tracker.restore();
  }
  assert.ok(result);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(
    tracker.synced.includes(backupsDir(state)),
    `backups/ must be fsynced (got ${tracker.synced.join(", ")})`,
  );
});

test("18. a concurrent reset lock fails without touching the notes; stale locks expire", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);
  const preview = asPreview(reset(dir));
  const lock = path.join(state, ".reset.lock");
  fs.mkdirSync(lock);

  const result = asResult(reset(dir, preview.fingerprint as string));
  assert.equal(result.status, "failed");
  assert.match(result.error as string, /in progress/i);
  assertOriginals(state, originals);
  assert.equal(fs.existsSync(backupsDir(state)), false, "nothing is backed up behind the lock");
  assert.equal(fs.existsSync(lock), true, "a lock we did not take is left alone");

  // A lock this old belongs to a killed process: the next reset discards it.
  const stale = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(lock, stale, stale);
  assert.equal(confirm(dir).status, "done");
  assert.equal(fs.existsSync(lock), false);
});

test("19. a note changed after the backup aborts before any replacement", (t) => {
  const root = tempRoot(t);
  const dir = project(root);
  const state = path.join(dir, ".compagnon");
  const originals = writeNotes(state);
  const preview = asPreview(reset(dir));

  // After the backup directory is flushed, another session edits progress.md.
  const tracker = trackFsync((target) => {
    if (/[\\/]backups[\\/]reset-[^\\/]+$/.test(target)) {
      fs.writeFileSync(path.join(state, "progress.md"), "changed during reset\n");
    }
  });
  let result: ResetResult | null = null;
  try {
    result = asResult(reset(dir, preview.fingerprint as string));
  } finally {
    tracker.restore();
  }
  assert.ok(result);
  assert.equal(result.status, "failed");
  assert.match(result.error as string, /changed during backup/i);
  assert.deepEqual(fs.readFileSync(path.join(state, "profile.md")), originals["profile.md"]);
  assert.equal(readNote(state, "progress.md"), "changed during reset\n");
  assert.equal(fs.existsSync(path.join(state, ".reset.lock")), false, "the lock is released");
});

// ---------------------------------------------------------------------------
// Guard rails
// ---------------------------------------------------------------------------

test("the reset module never reaches the global deck nor the home directory", () => {
  const source = fs.readFileSync(path.join(PKG_DIR, "src", "reset.ts"), "utf8");
  assert.doesNotMatch(source, /homedir/);
  assert.doesNotMatch(source, /node:os|from "os"/); // no home directory access at all
  // every write target is derived from the state directory it was given
  assert.doesNotMatch(source, /writeFileSync\(\s*(?!file|path\.join\(backup)/);
  // the only file names it knows about are the three notes and the backups dir
  assert.match(source, /"profile\.md", "progress\.md", "project-map\.md"/);
});
