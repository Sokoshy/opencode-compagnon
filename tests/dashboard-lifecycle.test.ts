/**
 * Phase 7 — explicit dashboard lifecycle (fake `createDashboard`, no port).
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  DASHBOARD_PAGE_FALLBACK,
  clearDashboardPageCache,
  createDashboardLifecycle,
  readDashboardPage,
} from "../src/dashboard-lifecycle.ts";
import type { DashboardHandle } from "../src/dashboard-server.ts";

const URL = "http://127.0.0.1:4747/";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

interface SetupOptions {
  start?: () => Promise<string | null>;
  autoOpen?: boolean;
  owned?: boolean;
  notifyThrows?: boolean;
  openThrows?: boolean;
  createThrows?: boolean;
}

function setup(options: SetupOptions = {}) {
  const calls = {
    start: 0,
    stop: 0,
    create: 0,
    notify: [] as string[],
    contexts: [] as unknown[],
    opened: [] as string[],
  };
  let current: string | null = null;
  const handle: DashboardHandle = {
    start: async () => {
      calls.start += 1;
      if (options.start) return options.start();
      current = URL;
      return current;
    },
    url: () => current,
    stop: () => {
      calls.stop += 1;
      current = null;
    },
    owned: () => options.owned ?? true,
  };
  const lifecycle = createDashboardLifecycle({
    getDeckDir: () => "/deck",
    getPort: () => 4747,
    getPage: "<html>test</html>",
    autoOpen: options.autoOpen ?? true,
    openBrowser: (url) => {
      calls.opened.push(url);
      if (options.openThrows) throw new Error("no browser");
      return true;
    },
    notify: (text, context) => {
      calls.notify.push(text);
      calls.contexts.push(context);
      if (options.notifyThrows) throw new Error("notify failed");
    },
    create: (() => {
      calls.create += 1;
      if (options.createThrows) throw new Error("create failed");
      return handle;
    }) as unknown as typeof import("../src/dashboard-server.ts").createDashboard,
  });
  return { lifecycle, calls, handle };
}

test("readDashboardPage: cached once, fallback on missing, cleanup clears cache", () => {
  const pkg = tmp("compagnon-dashboard-page-");
  const dir = path.join(pkg, "dashboard");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "dashboard.html");
  fs.writeFileSync(file, "<html>first</html>", "utf8");

  assert.equal(readDashboardPage(pkg), "<html>first</html>");
  fs.writeFileSync(file, "<html>second</html>", "utf8");
  assert.equal(readDashboardPage(pkg), "<html>first</html>", "read once, cached");

  clearDashboardPageCache(pkg);
  assert.equal(readDashboardPage(pkg), "<html>second</html>");

  const missing = tmp("compagnon-dashboard-missing-");
  assert.equal(readDashboardPage(missing), DASHBOARD_PAGE_FALLBACK);
  assert.match(DASHBOARD_PAGE_FALLBACK, /dashboard page missing/);
  assert.doesNotThrow(() => readDashboardPage(undefined as unknown as string));
});

test("lifecycle: no start at construction; start notifies and opens when stopped", async () => {
  const { lifecycle, calls } = setup();
  assert.equal(calls.start, 0);
  assert.equal(calls.create, 1);
  assert.equal(lifecycle.url(), null);

  const url = await lifecycle.start({ sessionID: "s1", delivery: "queue" });
  assert.equal(url, URL);
  assert.equal(calls.start, 1);
  assert.deepEqual(calls.notify, [`Dashboard: ${URL}`]);
  assert.deepEqual(calls.contexts, [{ sessionID: "s1", delivery: "queue" }]);
  assert.deepEqual(calls.opened, [URL]);
  assert.equal(lifecycle.url(), URL);
});

test("lifecycle: repeated on keeps the same URL and does not reopen the browser", async () => {
  const { lifecycle, calls } = setup();
  await lifecycle.start();
  await lifecycle.start();
  assert.equal(calls.start, 2);
  assert.deepEqual(calls.notify, [`Dashboard: ${URL}`, `Dashboard: ${URL}`]);
  assert.deepEqual(calls.opened, [URL]);
  assert.equal(lifecycle.url(), URL);
  assert.equal(lifecycle.owned(), true);
});

test("lifecycle: a reused server is reported detached, stop does not claim ownership", async () => {
  const { lifecycle, calls } = setup({ owned: false });
  const url = await lifecycle.start();
  assert.equal(url, URL);
  assert.equal(lifecycle.owned(), false);
  assert.equal(calls.notify.length, 1);
  assert.match(calls.notify[0]!, /detached — owned by another session/);
  assert.doesNotThrow(() => lifecycle.stop());
  assert.equal(calls.stop, 1);
  assert.equal(lifecycle.url(), null);
});

test("lifecycle: autoOpen false never opens; stop is idempotent; start after stop reopens", async () => {
  const { lifecycle, calls } = setup({ autoOpen: false });
  await lifecycle.start();
  assert.deepEqual(calls.opened, []);

  lifecycle.stop();
  lifecycle.stop();
  assert.equal(calls.stop, 2);
  assert.equal(lifecycle.url(), null);

  // autoOpen stays false, so even a fresh start does not open
  await lifecycle.start();
  assert.deepEqual(calls.opened, []);

  const opened = setup();
  await opened.lifecycle.start();
  opened.lifecycle.stop();
  await opened.lifecycle.start();
  assert.deepEqual(opened.calls.opened, [URL, URL]);
});

test("lifecycle: start null notifies unavailable; notify/open errors never throw", async () => {
  const missing = setup({ start: async () => null });
  assert.equal(await missing.lifecycle.start(), null);
  assert.deepEqual(missing.calls.notify, ["Dashboard unavailable."]);
  assert.deepEqual(missing.calls.opened, []);
  assert.equal(missing.lifecycle.url(), null);

  const notifyFail = setup({ notifyThrows: true });
  assert.equal(await notifyFail.lifecycle.start(), URL);
  assert.deepEqual(notifyFail.calls.opened, [URL]);

  const openFail = setup({ openThrows: true });
  assert.equal(await openFail.lifecycle.start(), URL);

  const startFail = setup({
    start: async () => {
      throw new Error("bind failed");
    },
  });
  assert.equal(await startFail.lifecycle.start(), null);
  assert.deepEqual(startFail.calls.notify, ["Dashboard unavailable."]);
});

test("lifecycle: create failure is a no-op start with unavailable notification", async () => {
  const { lifecycle, calls } = setup({ createThrows: true });
  assert.equal(calls.create, 1);
  assert.equal(await lifecycle.start(), null);
  assert.deepEqual(calls.notify, ["Dashboard unavailable."]);
  assert.equal(calls.start, 0);
  assert.doesNotThrow(() => lifecycle.stop());
  assert.doesNotThrow(() => lifecycle.cleanup());
});

test("lifecycle: cleanup stops and clears the page cache", async () => {
  const { lifecycle, calls } = setup();
  await lifecycle.start();
  lifecycle.cleanup();
  assert.equal(calls.stop, 1);
  assert.equal(lifecycle.url(), null);

  const pkg = tmp("compagnon-dashboard-cleanup-");
  const dir = path.join(pkg, "dashboard");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "dashboard.html");
  fs.writeFileSync(file, "before", "utf8");
  assert.equal(readDashboardPage(pkg), "before");
  fs.writeFileSync(file, "after", "utf8");
  lifecycle.cleanup();
  assert.equal(readDashboardPage(pkg), "after");
});
