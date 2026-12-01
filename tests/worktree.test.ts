/**
 * Worktree core — mirror, handle lifecycle, ordering, failure and cleanup.
 *
 * Unit tests fake the worktree API and exec; one integration test runs real
 * git in temporary directories (skipped when git is absent).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WorktreeDeps, WorktreeExec, WorktreeExecResult } from "../src/worktree.ts";
import { createBuilderWorktree } from "../src/worktree.ts";

interface Op {
  kind: "create" | "remove" | "exec";
  label: string;
  input?: unknown;
}

function unitDirs(): { main: string; wt: string } {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-wt-main-"));
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-wt-tree-"));
  fs.mkdirSync(path.join(main, "src"), { recursive: true });
  fs.writeFileSync(path.join(main, "src", "a.ts"), "tracked\n", "utf8");
  fs.writeFileSync(path.join(main, "notes.txt"), "untracked\n", "utf8");
  return { main, wt };
}

function fakeWorktree(log: Op[], directory: string, failCreate = false) {
  return {
    create: async (input: unknown) => {
      log.push({ kind: "create", label: "worktree.create", input });
      if (failCreate) throw new Error("worktree create failed");
      return { directory };
    },
    remove: async (input: unknown) => {
      log.push({ kind: "remove", label: "worktree.remove", input });
    },
  };
}

/** exec fake logging every call, dispatching by the joined git args. */
function fakeExec(
  log: Op[],
  dispatch: (args: string[], input: string | Buffer | undefined) => WorktreeExecResult,
): WorktreeExec {
  return (command, args, options = {}) => {
    log.push({ kind: "exec", label: `${command} ${args.join(" ")}`, input: options.input });
    return dispatch(args, options.input);
  };
}

/** Scripted dispatch: a suffix of the joined args → stdout, or an Error to throw. */
function script(commands: Record<string, string | Error>, applied?: string[]) {
  return (args: string[], input: string | Buffer | undefined): WorktreeExecResult => {
    const key = args.join(" ");
    for (const [suffix, out] of Object.entries(commands)) {
      if (!key.endsWith(suffix)) continue;
      if (out instanceof Error) throw out;
      if (suffix === "apply --binary") applied?.push(Buffer.isBuffer(input) ? input.toString("utf8") : (input ?? ""));
      return { stdout: out };
    }
    throw new Error(`unexpected git call: ${key}`);
  };
}

// A clean mirror: no tracked patch, no untracked file — everything else succeeds.
const EMPTY_MIRROR: Record<string, string | Error> = {
  "diff HEAD --binary": "",
  "ls-files --others --exclude-standard -z": "",
  "add -A": "",
  "--no-gpg-sign --no-verify --allow-empty": "",
  "rev-parse HEAD": "base123\n",
  "diff --binary base123": "",
  "status --porcelain": "",
};

function makeDeps(
  log: Op[],
  main: string,
  wt: string,
  dispatch: (args: string[], input: string | Buffer | undefined) => WorktreeExecResult,
): WorktreeDeps {
  return {
    worktree: fakeWorktree(log, wt) as unknown as WorktreeDeps["worktree"],
    cwd: main,
    exec: fakeExec(log, (args, input) => {
      if (args.join(" ").endsWith("rev-parse --show-toplevel")) return { stdout: main };
      return dispatch(args, input);
    }),
    now: () => 1234,
  };
}

function rootDispatch(
  main: string,
  dispatch: (args: string[], input: string | Buffer | undefined) => WorktreeExecResult,
) {
  return (args: string[], input: string | Buffer | undefined): WorktreeExecResult =>
    args.join(" ").endsWith("rev-parse --show-toplevel") ? { stdout: main } : dispatch(args, input);
}

function execAt(log: Op[], suffix: string): number {
  return log.findIndex((op) => op.kind === "exec" && op.label.endsWith(suffix));
}

test("lifecycle: create → mirror (patch + untracked) → diff → apply → remove order", async () => {
  const log: Op[] = [];
  const { main, wt } = unitDirs();
  const applied: string[] = [];
  const deps = makeDeps(
    log,
    main,
    wt,
    script(
      {
        "diff HEAD --binary": "PATCH",
        "ls-files --others --exclude-standard -z": "notes.txt\0",
        "apply --binary": "",
        "add -A": "",
        "--no-gpg-sign --no-verify --allow-empty": "",
        "rev-parse HEAD": "base123\n",
        "diff --binary base123": "",
        "status --porcelain": " M src/a.ts\n",
      },
      applied,
    ),
  );

  const handle = await createBuilderWorktree(deps, { sid: "ses_build123" });
  assert.ok(handle);
  assert.equal(handle.directory, wt);
  assert.equal(handle.baseline, "base123");
  assert.deepEqual(applied, ["PATCH"]); // tracked patch applied inside the worktree
  assert.equal(fs.readFileSync(path.join(wt, "notes.txt"), "utf8"), "untracked\n"); // untracked copied

  const createInput = log.find((op) => op.kind === "create")?.input as Record<string, unknown>;
  assert.equal(createInput.sourceDirectory, main);
  assert.match(createInput.directory as string, /compagnon-worktrees[/\\]builder-build123-1234$/);
  assert.equal(createInput.branch, "HEAD");

  assert.equal(await handle.hasChanges(), true);
  assert.equal(await handle.diff(), "");
  assert.deepEqual(await handle.apply(), { ok: true });
  assert.equal(applied.length, 1); // the empty worktree patch never ran git apply on main
  await handle.remove();

  const createAt = log.findIndex((op) => op.kind === "create");
  const removeAt = log.findIndex((op) => op.kind === "remove");
  assert.ok(createAt < execAt(log, "diff HEAD --binary"), "create before the tracked diff");
  assert.ok(
    execAt(log, "diff HEAD --binary") < execAt(log, "ls-files --others --exclude-standard -z"),
    "tracked diff before the untracked listing",
  );
  assert.ok(execAt(log, "ls-files --others --exclude-standard -z") < execAt(log, "apply --binary"));
  assert.ok(execAt(log, "apply --binary") < execAt(log, "add -A"));
  assert.ok(execAt(log, "rev-parse HEAD") > execAt(log, "apply --binary"));
  assert.equal(log[log.length - 1]?.kind, "remove", "remove is the last call");
  assert.deepEqual(log[removeAt]?.input, { directory: wt, force: true });
});

test("projectID: the real ctx.worktree shape (from/name; projectID in remove)", async () => {
  const log: Op[] = [];
  const { main } = unitDirs();
  const deps: WorktreeDeps = {
    worktree: fakeWorktree(log, "/wt/actual") as unknown as WorktreeDeps["worktree"],
    projectID: "p1",
    cwd: main,
    exec: fakeExec(log, (args, input) => {
      if (args.join(" ").endsWith("rev-parse --show-toplevel")) return { stdout: main };
      return script(EMPTY_MIRROR)(args, input);
    }),
    now: () => 1234,
  };
  const handle = await createBuilderWorktree(deps, { sid: "ses_build123" });
  assert.ok(handle);
  assert.equal(handle.directory, "/wt/actual"); // the directory create returned, not the suggestion
  assert.deepEqual(log.find((op) => op.kind === "create")?.input, {
    projectID: "p1",
    from: main,
    directory: path.join(os.tmpdir(), "compagnon-worktrees"),
    name: "builder-build123-1234",
    branch: "HEAD",
  });
  await handle.remove();
  assert.deepEqual(log.find((op) => op.kind === "remove")?.input, {
    projectID: "p1",
    directory: "/wt/actual",
    force: true,
  });
});

test("empty patch: no worktree apply during the mirror; apply() is a no-op ok", async () => {
  const log: Op[] = [];
  const { main, wt } = unitDirs();
  const deps = makeDeps(log, main, wt, script(EMPTY_MIRROR));
  const handle = await createBuilderWorktree(deps, { sid: "ses_empty" });
  assert.ok(handle);
  assert.equal(log.some((op) => op.kind === "exec" && op.label.endsWith("apply --binary")), false);
  assert.deepEqual(await handle.apply(), { ok: true });
  assert.equal(log.some((op) => op.kind === "exec" && op.label.endsWith("apply --binary")), false);
});

test("create failure → null; no exec, no remove", async () => {
  const log: Op[] = [];
  const { main, wt } = unitDirs();
  const deps: WorktreeDeps = {
    worktree: fakeWorktree(log, wt, true) as unknown as WorktreeDeps["worktree"],
    cwd: main,
    exec: fakeExec(log, rootDispatch(main, script(EMPTY_MIRROR))),
  };
  assert.equal(await createBuilderWorktree(deps, { sid: "ses_fail" }), null);
  assert.equal(log.filter((op) => op.kind === "create").length, 1);
  assert.equal(log.some((op) => op.kind === "remove"), false);
});

test("mirror failure → forced remove and null", async () => {
  const log: Op[] = [];
  const { main, wt } = unitDirs();
  const deps = makeDeps(
    log,
    main,
    wt,
    script({
      "diff HEAD --binary": "PATCH",
      "ls-files --others --exclude-standard -z": "",
      "apply --binary": new Error("apply exploded"),
    }),
  );
  assert.equal(await createBuilderWorktree(deps, { sid: "ses_boom" }), null);
  const removals = log.filter((op) => op.kind === "remove");
  assert.equal(removals.length, 1, "the failed mirror cleans the worktree up");
  assert.deepEqual(removals[0]?.input, { directory: wt, force: true });
});

test("apply failure → { ok:false, error }; worktree kept, error capped at 500 chars", async () => {
  const log: Op[] = [];
  const { main, wt } = unitDirs();
  const deps = makeDeps(
    log,
    main,
    wt,
    script({
      ...EMPTY_MIRROR,
      "diff --binary base123": "PATCH2",
      [`-C ${main} apply --binary`]: Object.assign(new Error("ignored"), { stderr: "E".repeat(600) }),
    }),
  );
  const handle = await createBuilderWorktree(deps, { sid: "ses_apply" });
  assert.ok(handle);
  const result = await handle.apply();
  assert.equal(result.ok, false);
  assert.equal(result.error, "E".repeat(500));
  assert.equal(log.some((op) => op.kind === "remove"), false, "the worktree is kept for inspection");
});

test("hasChanges: porcelain non-empty → true; empty → false; error → false", async () => {
  const cases = [
    [" M a.ts\n", true],
    ["", false],
    [new Error("status broke"), false],
  ] as const;
  for (const [status, expected] of cases) {
    const log: Op[] = [];
    const { main, wt } = unitDirs();
    const deps = makeDeps(log, main, wt, script({ ...EMPTY_MIRROR, "status --porcelain": status }));
    const handle = await createBuilderWorktree(deps, { sid: "ses_status" });
    assert.ok(handle);
    assert.equal(await handle.hasChanges(), expected, String(status));
  }
});

test("remove: default force, force=false, and errors swallowed", async () => {
  const log: Op[] = [];
  const { main, wt } = unitDirs();
  let broken = false;
  const deps: WorktreeDeps = {
    worktree: {
      create: async (input: unknown) => {
        log.push({ kind: "create", label: "worktree.create", input });
        return { directory: wt };
      },
      remove: async (input: unknown) => {
        log.push({ kind: "remove", label: "worktree.remove", input });
        if (broken) throw new Error("remove refused");
      },
    } as unknown as WorktreeDeps["worktree"],
    cwd: main,
    exec: fakeExec(log, rootDispatch(main, script(EMPTY_MIRROR))),
  };
  const handle = await createBuilderWorktree(deps, { sid: "ses_rm" });
  assert.ok(handle);
  await handle.remove(false);
  assert.deepEqual(log.findLast((op) => op.kind === "remove")?.input, { directory: wt, force: false });
  broken = true;
  await handle.remove(); // must not throw
  assert.equal(log.filter((op) => op.kind === "remove").length, 2);
});

test("invalid sid or unusable create result → null, never throws", async () => {
  const log: Op[] = [];
  const { main, wt } = unitDirs();
  const deps = makeDeps(log, main, wt, script(EMPTY_MIRROR));
  assert.equal(await createBuilderWorktree(deps, { sid: "" }), null);
  assert.equal(await createBuilderWorktree(deps, {} as { sid: string }), null);
  const unusable: WorktreeDeps = {
    worktree: { create: async () => ({}), remove: async () => {} } as unknown as WorktreeDeps["worktree"],
    cwd: main,
  };
  assert.equal(await createBuilderWorktree(unusable, { sid: "ses_x" }), null);
});

// ---------------------------------------------------------------------------
// Real-git integration (skipped when git is absent)
// ---------------------------------------------------------------------------

const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: ["ignore", "pipe", "ignore"] });
    return true;
  } catch {
    return false;
  }
})();

test("real git: mirror a dirty tree, then diff/apply back to main and remove", { skip: !hasGit }, async () => {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-wt-int-"));
  const git = (args: string[]): string =>
    execFileSync("git", args, { cwd: main, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  git(["config", "user.email", "compagnon@example.com"]);
  git(["config", "user.name", "compagnon"]);
  fs.writeFileSync(path.join(main, "tracked.txt"), "one\n", "utf8");
  fs.writeFileSync(path.join(main, ".gitignore"), "ignored.txt\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);
  const initial = git(["rev-parse", "HEAD"]).trim();

  // Dirty the main tree the way the builder finds it: tracked change,
  // untracked file, ignored file, one safe and one dangerous symlink.
  fs.writeFileSync(path.join(main, "tracked.txt"), "two\n", "utf8");
  fs.writeFileSync(path.join(main, "untracked.txt"), "notes\n", "utf8");
  fs.writeFileSync(path.join(main, "ignored.txt"), "noise\n", "utf8");
  fs.symlinkSync("tracked.txt", path.join(main, "safe.link"));
  fs.symlinkSync(os.tmpdir(), path.join(main, "danger.link"));
  // `cwd` is a subdirectory: git diff is root-relative, but git apply must run
  // from the root or it silently ignores files outside the subdirectory.
  const sub = path.join(main, "sub");
  fs.mkdirSync(sub, { recursive: true });

  // A worktree-definition-shaped dependency: real `git worktree add` at the
  // suggested destination, like the built-in git strategy.
  const deps = {
    worktree: {
      create: async (input: { directory: string; branch?: string }) => {
        execFileSync("git", ["worktree", "add", "--detach", "--", input.directory, input.branch ?? "HEAD"], {
          cwd: main,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { directory: input.directory };
      },
      remove: async (input: { directory: string }) => {
        execFileSync("git", ["worktree", "remove", "--force", input.directory], {
          cwd: main,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      },
    },
    cwd: sub,
  } as unknown as WorktreeDeps;

  const handle = await createBuilderWorktree(deps, { sid: "ses_integration" });
  assert.ok(handle, "real-git worktree creation failed");
  const wt = handle.directory;
  assert.notEqual(handle.baseline, initial); // a temporary baseline commit exists
  assert.equal(fs.readFileSync(path.join(wt, "tracked.txt"), "utf8"), "two\n"); // tracked patch applied
  assert.equal(fs.readFileSync(path.join(wt, "untracked.txt"), "utf8"), "notes\n"); // untracked copied
  assert.equal(fs.existsSync(path.join(wt, "safe.link")), true); // safe symlink copied
  assert.equal(fs.existsSync(path.join(wt, "danger.link")), false); // dangerous symlink refused
  assert.equal(fs.existsSync(path.join(wt, "ignored.txt")), false); // --exclude-standard
  assert.equal(await handle.hasChanges(), false); // the baseline commit left a clean tree

  // The "builder" edits inside the worktree.
  fs.writeFileSync(path.join(wt, "tracked.txt"), "three\n", "utf8");
  fs.writeFileSync(path.join(wt, "generated.txt"), "gen\n", "utf8");
  const binary = Buffer.from([0xff, 0x00, 0xfe, 0x01]);
  fs.writeFileSync(path.join(wt, "generated.bin"), binary);
  assert.equal(await handle.hasChanges(), true);
  const patch = await handle.diff();
  assert.match(patch, /three/);
  assert.match(patch, /generated\.txt/);

  assert.deepEqual(await handle.apply(), { ok: true });
  assert.equal(fs.readFileSync(path.join(main, "tracked.txt"), "utf8"), "three\n");
  assert.equal(fs.readFileSync(path.join(main, "generated.txt"), "utf8"), "gen\n");
  assert.deepEqual(fs.readFileSync(path.join(main, "generated.bin")), binary);

  await handle.remove();
  assert.equal(fs.existsSync(wt), false);
});

test("real git: a main-side conflict makes apply fail and keeps the worktree", { skip: !hasGit }, async () => {
  const main = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-wt-conflict-"));
  const git = (args: string[]): string =>
    execFileSync("git", args, { cwd: main, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  git(["config", "user.email", "compagnon@example.com"]);
  git(["config", "user.name", "compagnon"]);
  fs.writeFileSync(path.join(main, "file.txt"), "base\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);

  const deps = {
    worktree: {
      create: async (input: { directory: string; branch?: string }) => {
        execFileSync("git", ["worktree", "add", "--detach", "--", input.directory, input.branch ?? "HEAD"], {
          cwd: main,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
        return { directory: input.directory };
      },
      remove: async (input: { directory: string }) => {
        execFileSync("git", ["worktree", "remove", "--force", input.directory], {
          cwd: main,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        });
      },
    },
    cwd: main,
  } as unknown as WorktreeDeps;

  const handle = await createBuilderWorktree(deps, { sid: "ses_conflict" });
  assert.ok(handle);
  fs.writeFileSync(path.join(handle.directory, "file.txt"), "builder\n", "utf8");
  // Main moves to a conflicting value after the baseline.
  fs.writeFileSync(path.join(main, "file.txt"), "main-moved\n", "utf8");

  const failed = await handle.apply();
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /patch|apply/i);
  assert.equal(fs.existsSync(handle.directory), true, "worktree kept for manual merge");
  await handle.remove();
});
