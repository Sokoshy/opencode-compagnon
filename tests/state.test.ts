/**
 * Port of vibe-wise `tests/test_session_start.py` (MIT, Copyright (c) 2026
 * Noah Kim) to the pure modules of pi-compagnon.
 *
 * The Python suite runs the real SessionStart hook as a subprocess. Here the
 * hook glue does not exist yet (it lands with `extensions/index.ts`), so these
 * tests drive the pure functions the hook will call:
 * `discoverStateDir` / `profileIsActive` / `gitRoot` / `defaultStateDir` /
 * `hasPendingDecision` (state.ts) and `buildRestoreMessage` (restore.ts).
 *
 * Run: `node --test tests/state.test.ts`
 */

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  defaultStateDir,
  discoverStateDir,
  gitRoot,
  hasPendingDecision,
  profileIsActive,
} from "../src/state.ts";
import { RESTORE_CUSTOM_TYPE, buildRestoreMessage } from "../src/restore.ts";
import {
  DEFAULT_PORT,
  HOST_DIR_NAME,
  configFilePath,
  defaultConfig,
  compagnonDir,
  learnerProfilePath,
  legacyCompagnonDir,
  loadConfig,
  normalizeConfig,
  saveConfig,
  updateConfig,
} from "../src/config.ts";
import { shapeCheckAddedText } from "../src/dial.ts";
import { appendBuildLog } from "../src/build-log.ts";
import { setLearningModeLine } from "../src/profile.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const SKILL_DIR = path.join(PKG_DIR, "skills", "compagnon");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Fresh temp directory, resolved (no `/var` vs `/private/var` surprises), removed after the test. */
function tempRoot(t: TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-compagnon-test-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Real repository (port of the Python suite's `git init` on the project folder). */
function initGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  return dir;
}

/** A project with a Git repo, as in the Python `setUp`. */
function projectFixture(t: TestContext): { root: string; project: string } {
  const root = tempRoot(t);
  const project = initGitRepo(path.join(root, "project with spaces"));
  return { root, project };
}

/** Write the three state files; `mode` is `active` or `paused`. */
function writeState(project: string, mode = "active"): string {
  const dir = path.join(project, ".compagnon");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "profile.md"),
    `# Learner Profile\nLearning mode: ${mode}\nOnboarding: complete\n` +
      "Checkpoint frequency: Light\nQuestion style: Open-ended\n" +
      "Implementation style: AI writes code\nStrong concepts: HTTP request flow\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "project-map.md"),
    "# Project Map\nCLI → service.ts → SQLite\n",
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "progress.md"),
    "# Learning Progress\n## Transactions\n" +
      "Demonstrated understanding: two writes must succeed together.\n" +
      "## Queues\nNeeds reinforcement: retries.\n",
    "utf8",
  );
  return dir;
}

/** Move `.compagnon/` aside to the legacy name, in place (no migration). */
function toLegacy(stateDir: string): string {
  const legacy = path.join(path.dirname(stateDir), ".sensible-vibes");
  fs.renameSync(stateDir, legacy);
  return legacy;
}

/** Byte-exact snapshot of a directory's files, to prove nothing was rewritten. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    out[name] = fs.readFileSync(path.join(dir, name)).toString("base64");
  }
  return out;
}

/** The restoration text for a project's state directory. */
function restoreFor(stateDir: string): string {
  return buildRestoreMessage(stateDir, SKILL_DIR);
}

/** Points `$HOME` at a temp directory (`os.homedir()` honours it on POSIX). */
function tempHome(t: TestContext): string {
  const home = path.join(tempRoot(t), "home");
  fs.mkdirSync(home, { recursive: true });
  const previous = process.env.HOME;
  const previousHomedir = os.homedir;
  process.env.HOME = home;
  os.homedir = () => home;
  t.after(() => {
    os.homedir = previousHomedir;
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  return home;
}

// ---------------------------------------------------------------------------
// Discovery: project boundaries
// ---------------------------------------------------------------------------

test("fresh project is inactive and nothing is written", (t) => {
  const { project } = projectFixture(t);
  assert.equal(gitRoot(project), project);
  assert.equal(discoverStateDir(project), null);
  assert.deepEqual(fs.readdirSync(project), [".git"]);
});

test("restore covers every session lifecycle (startup, resume, clear, compact, fork)", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const expected = restoreFor(state);
  for (const source of ["startup", "resume", "clear", "compact", "fork"]) {
    // The pure builder is lifecycle-independent: index.ts calls it for each of
    // these reasons, so the same pointers must come out every time.
    const info = discoverStateDir(project);
    assert.ok(info, source);
    assert.equal(restoreFor(info.dir), expected, source);
    assert.ok(expected.includes(path.join(SKILL_DIR, "SKILL.md")), source);
    assert.ok(expected.includes(state), source);
    assert.ok(expected.includes("Read profile.md and project-map.md"), source);
    assert.ok(expected.includes("Search the entire progress.md"), source);
    // Pointers only: no note excerpts in the restored context.
    assert.ok(!expected.includes("Checkpoint frequency: Light"), source);
    assert.ok(!expected.includes("two writes must succeed together"), source);
  }
});

test("existing repo restores from a nested working directory", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const nested = path.join(project, "src", "services");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "service.ts"), "export function run() { return 'ok'; }\n");
  const info = discoverStateDir(nested);
  assert.deepEqual(info, { dir: state, legacy: false });
  assert.ok(profileIsActive(path.join(info.dir, "profile.md")));
  assert.ok(restoreFor(info.dir).includes(state));
});

test("no-git project restores from its own folder", (t) => {
  const root = tempRoot(t);
  const project = path.join(root, "fresh-no-git");
  fs.mkdirSync(project);
  const state = writeState(project);
  assert.equal(gitRoot(project), null);
  assert.deepEqual(discoverStateDir(project), { dir: state, legacy: false });
  assert.ok(restoreFor(state).includes(state));
});

test("no-git project ignores parent folder notes", (t) => {
  // A session once started in a shared parent (like ~/Documents) must not
  // supply notes to every plain project folder beneath it.
  const root = tempRoot(t);
  const parent = path.join(root, "documents");
  const project = path.join(parent, "throwaway", "plain-project");
  fs.mkdirSync(project, { recursive: true });
  writeState(parent);
  assert.equal(gitRoot(project), null);
  assert.equal(discoverStateDir(project), null);

  const empty = path.join(parent, "other");
  const nested = path.join(empty, "plain");
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(path.join(empty, ".compagnon"));
  assert.equal(discoverStateDir(nested), null);
});

test("no-git project prefers its own notes over parent notes", (t) => {
  const root = tempRoot(t);
  const parent = path.join(root, "documents");
  const project = path.join(parent, "plain-project");
  fs.mkdirSync(project, { recursive: true });
  writeState(parent, "paused");
  const own = writeState(project);
  const info = discoverStateDir(project);
  assert.equal(info?.dir, own);
  assert.equal(profileIsActive(path.join(own, "profile.md")), true);
});

test(".compagnon wins over legacy at the same level", (t) => {
  const { project } = projectFixture(t);
  toLegacy(writeState(project));
  const fresh = writeState(project, "paused");
  assert.deepEqual(discoverStateDir(project), { dir: fresh, legacy: false });
  assert.equal(profileIsActive(path.join(fresh, "profile.md")), false);
});

test("nearest legacy notes take precedence over parent notes", (t) => {
  const { project } = projectFixture(t);
  const rootState = writeState(project);
  assert.equal(profileIsActive(path.join(rootState, "profile.md")), true);
  const child = path.join(project, "package");
  fs.mkdirSync(child);
  const childLegacy = toLegacy(writeState(child, "paused"));
  assert.deepEqual(discoverStateDir(child), { dir: childLegacy, legacy: true });
  assert.equal(profileIsActive(path.join(childLegacy, "profile.md")), false);
});

test("nested repository and worktree do not borrow the parent profile", (t) => {
  const { project } = projectFixture(t);
  writeState(project);
  const fixtures: ReadonlyArray<readonly [string, boolean]> = [
    ["nested-repo", false],
    ["worktree", true],
  ];
  for (const [name, gitIsFile] of fixtures) {
    const child = path.join(project, name);
    fs.mkdirSync(child);
    if (gitIsFile) {
      // A worktree root: `.git` is a file pointing elsewhere.
      fs.writeFileSync(path.join(child, ".git"), "gitdir: /some/other/repo/.git/worktrees/test\n");
    } else {
      fs.mkdirSync(path.join(child, ".git"));
    }
    assert.equal(gitRoot(child), child, name);
    assert.equal(discoverStateDir(child), null, name);
  }
});

test("nearest state wins", (t) => {
  const { project } = projectFixture(t);
  const rootState = writeState(project);
  const child = path.join(project, "package");
  fs.mkdirSync(child);
  const childState = writeState(child, "paused");
  assert.deepEqual(discoverStateDir(child), { dir: childState, legacy: false });
  assert.equal(profileIsActive(path.join(childState, "profile.md")), false);
  assert.equal(profileIsActive(path.join(rootState, "profile.md")), true);
});

test("legacy notes restore without migration", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const legacy = toLegacy(state);
  const before = snapshot(legacy);
  const info = discoverStateDir(project);
  assert.deepEqual(info, { dir: legacy, legacy: true });
  assert.ok(info);
  const message = restoreFor(info.dir);
  assert.ok(message.includes("pi-compagnon is active"));
  assert.ok(message.includes(legacy));
  assert.ok(message.includes("Read profile.md and project-map.md"));
  // Used in place: no `.compagnon/`, no rewrite of the existing notes.
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(snapshot(legacy), before);
});

test("legacy notes respect the worktree boundary", (t) => {
  const { project } = projectFixture(t);
  toLegacy(writeState(project));
  const child = path.join(project, "worktree");
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, ".git"), "gitdir: /another/repo/.git/worktrees/test\n");
  assert.equal(discoverStateDir(child), null);
});

// ---------------------------------------------------------------------------
// Discovery: symlinks are refused, never followed
// ---------------------------------------------------------------------------

test("symlinked state directory is not read", (t) => {
  const { root, project } = projectFixture(t);
  const state = writeState(project);
  const alternate = path.join(root, "alternate");
  fs.mkdirSync(alternate);
  fs.symlinkSync(state, path.join(alternate, ".compagnon"), "dir");
  assert.equal(discoverStateDir(alternate), null);
});

test("symlinked .compagnon does not fall back to legacy", (t) => {
  const { root, project } = projectFixture(t);
  toLegacy(writeState(project));
  fs.symlinkSync(path.join(root, "missing"), path.join(project, ".compagnon"), "dir");
  assert.equal(discoverStateDir(project), null);
});

test("symlinked profile is not read", (t) => {
  const { root, project } = projectFixture(t);
  const state = writeState(project);
  const outside = path.join(root, "outside.md");
  fs.writeFileSync(outside, "Learning mode: active\nPRIVATE\n");
  const profile = path.join(state, "profile.md");
  fs.rmSync(profile);
  fs.symlinkSync(outside, profile);
  assert.equal(profileIsActive(profile), false);
});

test("a .compagnon file blocks the legacy fallback", (t) => {
  const { project } = projectFixture(t);
  toLegacy(writeState(project));
  // Present but not a directory: the first candidate is invalid, so discovery
  // stops instead of loading the legacy sibling or a parent's notes.
  fs.writeFileSync(path.join(project, ".compagnon"), "not a directory\n");
  assert.equal(discoverStateDir(project), null);
});

// ---------------------------------------------------------------------------
// Activation: profile_is_active
// ---------------------------------------------------------------------------

test("paused state is not reactivated by compaction", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project, "paused");
  assert.deepEqual(discoverStateDir(project), { dir: state, legacy: false });
  // A compaction replays the same restore path; paused means no restore at all.
  assert.equal(profileIsActive(path.join(state, "profile.md")), false);
});

test("paused mode beyond an old profile cutoff is respected", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const profile = path.join(state, "profile.md");
  // ~85 KiB before the marker, well past the hook's 64 KiB stdin limit: the
  // whole file must be scanned, not just a prefix.
  fs.writeFileSync(
    profile,
    `# Profile\n${"Older preference.\n".repeat(5000)}Learning mode: paused\n`,
    "utf8",
  );
  assert.ok(fs.statSync(profile).size > 65536);
  assert.equal(profileIsActive(profile), false);
});

test("legacy profile without a mode line still restores", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  fs.writeFileSync(path.join(state, "profile.md"), "# Learner Profile\nExperience: Beginner\n");
  assert.equal(profileIsActive(path.join(state, "profile.md")), true);
  assert.ok(restoreFor(state).includes(state));
});

test("unreadable or empty profile does not activate", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const profile = path.join(state, "profile.md");
  // Whitespace only, empty, then bytes that are not valid UTF-8.
  for (const content of ["", " \n\t\n", "   \n"]) {
    fs.writeFileSync(profile, content, "utf8");
    assert.equal(profileIsActive(profile), false, JSON.stringify(content));
  }
  fs.writeFileSync(profile, Buffer.from([0xff, 0xfe, 0x00]));
  assert.equal(profileIsActive(profile), false, "invalid utf-8");
  // A directory where the profile should be is not a file either.
  assert.equal(profileIsActive(state), false);
});

test("malformed inputs exit cleanly", (t) => {
  const { project } = projectFixture(t);
  const file = path.join(project, "plain.txt");
  fs.writeFileSync(file, "not a state directory\n");
  // Resolution of an empty path lands on the process cwd: no throw, no crash.
  assert.doesNotThrow(() => discoverStateDir(""));
  assert.doesNotThrow(() => gitRoot(""));
  assert.equal(discoverStateDir(path.join(project, "does-not-exist", "deeper")), null);
  assert.equal(discoverStateDir(file), null);
  assert.equal(profileIsActive(""), false);
  assert.equal(profileIsActive(path.join(project, "missing-profile.md")), false);
  assert.equal(hasPendingDecision(""), false);
  assert.equal(hasPendingDecision(file), false);
  assert.equal(hasPendingDecision(project), false);
  assert.doesNotThrow(() => buildRestoreMessage("", ""));
  assert.equal(typeof buildRestoreMessage("", ""), "string");
  assert.equal(defaultStateDir(project), path.join(project, ".compagnon"));
  assert.equal(RESTORE_CUSTOM_TYPE, "compagnon-restore");
});

// ---------------------------------------------------------------------------
// Restoration message: pointers only, stable size, pending decisions
// ---------------------------------------------------------------------------

test("restore message points at the global learner profile", (t) => {
  const home = tempHome(t);
  const message = buildRestoreMessage("/proj/.compagnon", SKILL_DIR);
  assert.ok(
    message.includes(
      `Global learner profile: ${path.join(home, ".compagnon", HOST_DIR_NAME, "learner.md")}`,
    ),
    message,
  );
  assert.ok(message.includes("Read profile.md and project-map.md"), "project pointers stay intact");
});

test("incomplete onboarding survives a restart", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  fs.writeFileSync(
    path.join(state, "profile.md"),
    "Learning mode: active\nOnboarding: incomplete\n" +
      "Remaining onboarding: stack familiarity\n",
    "utf8",
  );
  const message = restoreFor(state);
  assert.ok(profileIsActive(path.join(state, "profile.md")));
  assert.ok(message.includes(state));
  assert.ok(message.includes("If onboarding is incomplete"));
  assert.ok(message.includes("ask only unanswered questions"));
});

test("missing map and progress do not discard preferences", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const map = path.join(state, "project-map.md");
  const progress = path.join(state, "progress.md");
  fs.rmSync(map);
  fs.rmSync(progress);
  assert.equal(hasPendingDecision(progress), false);
  assert.ok(profileIsActive(path.join(state, "profile.md")));
  const message = restoreFor(state);
  assert.ok(message.includes(state));
  assert.ok(message.includes("Discover optional files before reading"));
  assert.ok(message.includes("Recreate missing notes only from evidence"));
});

test("large notes do not change the bootstrap or hide a pending restore", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const before = restoreFor(state);

  fs.appendFileSync(path.join(state, "profile.md"), "a".repeat(100000), "utf8");
  fs.writeFileSync(path.join(state, "project-map.md"), "b".repeat(100000), "utf8");
  const progress = path.join(state, "progress.md");
  fs.writeFileSync(
    progress,
    `${"## Earlier learning\n"}${"Older summary.\n".repeat(10000)}` +
      "## Pending decision\nAwaiting approval to implement SQLite.\n",
    "utf8",
  );

  const after = restoreFor(state);
  assert.ok(after.length < 10000);
  assert.equal(after, before);
  assert.ok(after.includes("Search the entire progress.md"));
  assert.ok(after.includes("read their complete sections"));
  assert.ok(!after.includes("Earlier learning"));
  assert.ok(!after.includes("SQLite"));

  // The pending decision is still detectable and the profile is still active.
  assert.equal(profileIsActive(path.join(state, "profile.md")), true);
  assert.equal(hasPendingDecision(progress), true);
});

test("compaction points to a pending decision without inventing approval", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const progress = path.join(state, "progress.md");
  fs.appendFileSync(
    progress,
    "## Pending decision\nUse SQLite. Awaiting Implement or a question.\n" +
      "- Pending decision: JSON storage; waiting for Implement.\n",
    "utf8",
  );
  assert.equal(hasPendingDecision(progress), true);

  const message = restoreFor(state);
  assert.ok(message.includes("Search the entire progress.md for pending decisions"));
  assert.ok(message.includes("before coding"));
  assert.ok(message.includes("await implementation approval"));
  assert.ok(message.includes("Restarting or compacting is not approval"));
  // Still pointers only: no note content, so nothing can look pre-approved.
  assert.ok(!message.includes("Use SQLite"));
  assert.ok(!message.includes("JSON storage"));

  // Pending sections are found by heading, whatever the topic.
  fs.writeFileSync(progress, "# Learning Progress\n## PENDING\nAwaiting Design.\n", "utf8");
  assert.equal(hasPendingDecision(progress), true);
  fs.writeFileSync(progress, "# Learning Progress\n## Pending approval\nx\n", "utf8");
  assert.equal(hasPendingDecision(progress), true);
  fs.writeFileSync(progress, "# Learning Progress\n## Notes\nnot pending\n", "utf8");
  assert.equal(hasPendingDecision(progress), false);
  // A `Pending` mention in a body line is not a section title.
  fs.writeFileSync(progress, "Pending decision in a body line\n", "utf8");
  assert.equal(hasPendingDecision(progress), false);
});

test("restore never changes state", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const beforeState = snapshot(state);
  const beforeProject = fs.readdirSync(project).sort();
  const beforeProfile = fs.statSync(path.join(state, "profile.md")).mtimeMs;

  const info = discoverStateDir(project);
  assert.ok(info);
  profileIsActive(path.join(info.dir, "profile.md"));
  hasPendingDecision(path.join(info.dir, "progress.md"));
  restoreFor(info.dir);

  assert.deepEqual(snapshot(state), beforeState);
  assert.deepEqual(fs.readdirSync(project).sort(), beforeProject);
  assert.equal(fs.statSync(path.join(state, "profile.md")).mtimeMs, beforeProfile);
});

// ---------------------------------------------------------------------------
// Global config (~/.compagnon/config.json, decisions.md D13)
// ---------------------------------------------------------------------------

test("config: defaults when the file is absent", (t) => {
  const home = tempHome(t);
  assert.equal(compagnonDir(), path.join(home, ".compagnon", HOST_DIR_NAME));
  assert.equal(configFilePath(), path.join(home, ".compagnon", HOST_DIR_NAME, "config.json"));
  assert.equal(learnerProfilePath(), path.join(home, ".compagnon", HOST_DIR_NAME, "learner.md"));
  assert.deepEqual(defaultConfig(), {
    level: 1,
    gate: "off",
    mode: "sidecar",
    builderModel: "",
    builderWorktree: "auto",
    dashboard: { port: DEFAULT_PORT },
  });
  assert.deepEqual(loadConfig(), defaultConfig());
});

test("config: legacy global files migrate once into the host dir", (t) => {
  tempHome(t);
  const legacy = legacyCompagnonDir();
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "config.json"), JSON.stringify({ level: 4, gate: "on" }), "utf8");
  fs.writeFileSync(path.join(legacy, "deck.json"), JSON.stringify({ version: 1 }), "utf8");

  const loaded = loadConfig();
  assert.equal(loaded.level, 4);
  assert.equal(loaded.gate, "on");
  assert.equal(fs.existsSync(path.join(compagnonDir(), "deck.json")), true);
  assert.equal(fs.existsSync(path.join(legacy, `.migrated-${HOST_DIR_NAME}`)), true);

  // The legacy file is only a seed; later host edits stay host-local.
  fs.writeFileSync(configFilePath(), JSON.stringify({ level: 2 }), "utf8");
  assert.equal(loadConfig().level, 2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(legacy, "config.json"), "utf8")).level, 4);

  // The marker makes the migration one-shot: a deleted host file is not re-copied.
  fs.rmSync(configFilePath());
  assert.deepEqual(loadConfig(), defaultConfig());
});

test("config: an existing host dir without marker receives missing legacy files", (t) => {
  tempHome(t);
  const legacy = legacyCompagnonDir();
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "config.json"), JSON.stringify({ level: 4 }), "utf8");
  fs.writeFileSync(path.join(legacy, "deck.json"), JSON.stringify({ version: 1, lessons: [] }), "utf8");

  const host = compagnonDir();
  fs.mkdirSync(host, { recursive: true });
  fs.writeFileSync(
    path.join(host, "deck.json"),
    JSON.stringify({ version: 1, lessons: [{ id: "host" }] }),
    "utf8",
  );

  assert.equal(loadConfig().level, 4);
  assert.equal(fs.existsSync(path.join(host, "config.json")), true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(host, "deck.json"), "utf8")).lessons[0].id,
    "host",
    "existing host state is never overwritten",
  );
  assert.equal(fs.existsSync(path.join(legacy, `.migrated-${HOST_DIR_NAME}`)), true);
});

test("config: corrupt or partial files keep per-field defaults", (t) => {
  tempHome(t);
  const dir = compagnonDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");

  fs.writeFileSync(file, "{ not json");
  assert.deepEqual(loadConfig(), defaultConfig());

  fs.writeFileSync(file, "[]");
  assert.deepEqual(loadConfig(), defaultConfig());

  fs.writeFileSync(file, JSON.stringify({ level: 4, gate: "on", dashboard: { port: 5000 } }));
  assert.deepEqual(loadConfig(), {
    level: 4,
    gate: "on",
    mode: "sidecar",
    builderModel: "",
    builderWorktree: "auto",
    dashboard: { port: 5000 },
  });

  // Out-of-range or mistyped fields fall back one by one.
  fs.writeFileSync(
    file,
    JSON.stringify({ level: 9, gate: "maybe", mode: "nope", builderModel: 3, dashboard: "x" }),
  );
  assert.deepEqual(loadConfig(), defaultConfig());
  assert.deepEqual(normalizeConfig(null), defaultConfig());
});

test("config: save is atomic, creates the directory and round-trips", (t) => {
  tempHome(t);
  const wanted = {
    level: 3,
    gate: "on" as const,
    mode: "inline" as const,
    builderModel: "mistral/mistral-large-4#high",
    builderWorktree: "on" as const,
    dashboard: { port: 4800 },
  };
  assert.equal(saveConfig(wanted), true);
  assert.deepEqual(loadConfig(), wanted);
  // No temp file left behind, and the file is valid JSON on its own.
  assert.deepEqual(fs.readdirSync(compagnonDir()), ["config.json"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFilePath(), "utf8")), wanted);
});

test("config: save returns false instead of throwing", (t) => {
  const home = tempHome(t);
  // A file where the directory should be makes every write fail.
  fs.mkdirSync(path.join(home, ".compagnon"), { recursive: true });
  fs.writeFileSync(path.join(home, ".compagnon", "opencode"), "not a directory\n");
  assert.equal(saveConfig(defaultConfig()), false);
  assert.deepEqual(loadConfig(), defaultConfig());
});

test("config: a UTF-8 BOM is ignored on load", (t) => {
  tempHome(t);
  const dir = compagnonDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "config.json"),
    `\uFEFF${JSON.stringify({ level: 4, gate: "on" })}`,
    "utf8",
  );
  const loaded = loadConfig();
  assert.equal(loaded.level, 4);
  assert.equal(loaded.gate, "on");
});

test("config: builderWorktree defaults to auto, maps legacy booleans, round-trips", (t) => {
  tempHome(t);
  assert.equal(defaultConfig().builderWorktree, "auto");
  assert.equal(normalizeConfig({ builderWorktree: "auto" }).builderWorktree, "auto");
  assert.equal(normalizeConfig({ builderWorktree: "on" }).builderWorktree, "on");
  assert.equal(normalizeConfig({ builderWorktree: "off" }).builderWorktree, "off");
  // Legacy boolean configs keep their meaning.
  assert.equal(normalizeConfig({ builderWorktree: true }).builderWorktree, "on");
  assert.equal(normalizeConfig({ builderWorktree: false }).builderWorktree, "off");
  // Anything else keeps the default.
  for (const bad of [1, 0, null, [], {}, "maybe"]) {
    assert.equal(normalizeConfig({ builderWorktree: bad }).builderWorktree, "auto", JSON.stringify(bad));
  }
  // Round-trip through disk.
  assert.equal(updateConfig({ builderWorktree: "on" }), true);
  assert.equal(loadConfig().builderWorktree, "on");
  assert.equal(JSON.parse(fs.readFileSync(configFilePath(), "utf8")).builderWorktree, "on");
  assert.equal(updateConfig({ builderWorktree: "off" }), true);
  assert.equal(loadConfig().builderWorktree, "off");
});

test("config: updateConfig patches and reports a failed save", (t) => {
  tempHome(t);
  assert.equal(updateConfig({ level: 5, mode: "inline" }), true);
  const saved = loadConfig();
  assert.equal(saved.level, 5);
  assert.equal(saved.mode, "inline");
  assert.equal(saved.gate, defaultConfig().gate, "untouched fields survive");
  assert.equal(saved.dashboard.port, DEFAULT_PORT);

  // A file where the directory should be: the helper reports the failure.
  const dir = compagnonDir();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.writeFileSync(dir, "not a directory\n");
  assert.equal(updateConfig({ level: 2 }), false);
});

// ---------------------------------------------------------------------------
// Dial: marker word boundaries and quoted dict keys
// ---------------------------------------------------------------------------

test("dial: `todos` is not a TODO/FIXME marker", () => {
  const text = "function render(todos) {\n  a();\n  b();\n  c();\n  render(todos);\n}";
  const result = shapeCheckAddedText(text, ".ts");
  assert.equal(result.ok, false, "render(todos) must count as a statement");
  assert.match(result.reason ?? "", /statements inside a single body/);
  // The real marker still holds a body open.
  assert.equal(shapeCheckAddedText("function f() {\n  TODO\n}", ".ts").ok, true);
});

test("dial: quoted dictionary keys are signatures, not statements", () => {
  const text = [
    "def make_config():",
    "    config = {",
    '        "host": "localhost",',
    '        "port": 8080,',
    '        "debug": True,',
    '        "user": "admin",',
    "    }",
    "    return config",
  ].join("\n");
  const result = shapeCheckAddedText(text, ".py");
  assert.equal(result.ok, true, result.reason);
});

// ---------------------------------------------------------------------------
// Profile: resume coherence, strict UTF-8, atomic rewrite
// ---------------------------------------------------------------------------

test("profile: resume rewrites every Learning mode line", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project, "paused");
  const profile = path.join(state, "profile.md");
  fs.appendFileSync(profile, "Learning mode: paused\n");
  assert.equal(profileIsActive(profile), false);

  assert.equal(setLearningModeLine(profile, "active"), true);
  const text = fs.readFileSync(profile, "utf8");
  assert.doesNotMatch(text, /^Learning mode: paused$/im, "no paused line may survive");
  assert.equal((text.match(/^Learning mode: active$/gim) ?? []).length, 2);
  assert.equal(profileIsActive(profile), true);
});

test("profile: invalid UTF-8 and failed renames leave the bytes untouched", (t) => {
  const { project } = projectFixture(t);
  const state = writeState(project);
  const profile = path.join(state, "profile.md");

  const invalid = Buffer.from([0x23, 0x20, 0xe9, 0x0a]); // "# \xE9\n"
  fs.writeFileSync(profile, invalid);
  assert.equal(setLearningModeLine(profile, "paused"), false);
  assert.deepEqual(fs.readFileSync(profile), invalid, "invalid UTF-8 is never rewritten");
  assert.deepEqual(fs.readdirSync(state).filter((name) => name.endsWith(".tmp")), []);

  fs.writeFileSync(profile, "# Learner\nBody stays\n", "utf8");
  const originalRename = fs.renameSync;
  try {
    (fs as unknown as { renameSync: unknown }).renameSync = () => {
      throw new Error("simulated rename failure");
    };
    assert.equal(setLearningModeLine(profile, "active"), false);
  } finally {
    (fs as unknown as { renameSync: unknown }).renameSync = originalRename;
  }
  assert.equal(fs.readFileSync(profile, "utf8"), "# Learner\nBody stays\n");
  assert.deepEqual(fs.readdirSync(state).filter((name) => name.endsWith(".tmp")), []);

  assert.equal(setLearningModeLine(profile, "active"), true);
  const text = fs.readFileSync(profile, "utf8");
  assert.match(text, /^Learning mode: active$/m);
  assert.match(text, /Body stays/, "existing content is preserved");
});

// ---------------------------------------------------------------------------
// Build log: strict UTF-8, atomic rewrite, symlinks refused
// ---------------------------------------------------------------------------

test("build log: invalid UTF-8 is refused; content survives an atomic append", (t) => {
  const dir = tempRoot(t);
  const file = path.join(dir, "progress.md");
  const invalid = Buffer.from([0x23, 0x20, 0xe9, 0x0a]); // "# \xE9\n"
  fs.writeFileSync(file, invalid);
  appendBuildLog(file, "must not write");
  assert.deepEqual(fs.readFileSync(file), invalid, "invalid UTF-8 is never rewritten");

  fs.writeFileSync(file, "# Progress\n\nLearner note stays\n", "utf8");
  appendBuildLog(file, "wrote src/app.ts");
  const text = fs.readFileSync(file, "utf8");
  assert.match(text, /Learner note stays/);
  assert.match(text, /wrote src\/app\.ts/);
  assert.match(text, /## Build log/);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);

  const outside = path.join(dir, "outside.md");
  fs.writeFileSync(outside, "# Outside\n", "utf8");
  const linked = path.join(dir, "linked.md");
  fs.symlinkSync(outside, linked);
  appendBuildLog(linked, "must not write");
  assert.equal(fs.readFileSync(outside, "utf8"), "# Outside\n");
});

// ---------------------------------------------------------------------------
// gitRoot: stable across symlinked working directories
// ---------------------------------------------------------------------------

test("gitRoot resolves a symlinked cwd to the real repository root", (t) => {
  const { root, project } = projectFixture(t);
  const alias = path.join(root, "project-alias");
  fs.symlinkSync(project, alias, "dir");
  fs.mkdirSync(path.join(project, "src"));
  assert.equal(gitRoot(alias), project);
  assert.equal(gitRoot(path.join(alias, "src")), project);
  assert.equal(discoverStateDir(path.join(alias, "src")), null);
});
