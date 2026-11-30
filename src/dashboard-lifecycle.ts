/**
 * Phase 7 — explicit dashboard lifecycle (no auto-start).
 *
 * `createDashboard` owns the loopback server; this module only wires the
 * `/compagnon dashboard on|off` lifecycle:
 * - page is read once and cached (module-level, clearable);
 * - `start()` is idempotent, notifies the explicit command, and opens the
 *   browser only when the URL changed / the dashboard was stopped;
 * - `stop()`/`cleanup()` never throw;
 * - nothing starts at construction/setup; only the command calls `start()`.
 */

import fs from "node:fs";
import path from "node:path";

import {
  createDashboard,
  type DashboardHandle,
  type DashboardOptions,
} from "./dashboard-server.ts";

export const DASHBOARD_PAGE_FALLBACK =
  '<!doctype html><meta charset="utf-8"><title>compagnon dashboard</title><p>dashboard page missing</p>';

const pageCache = new Map<string, string>();

/** Read `pkgDir/dashboard/dashboard.html` once; fallback on any error/empty. */
export function readDashboardPage(pkgDir: string): string {
  try {
    const key = typeof pkgDir === "string" ? pkgDir : String(pkgDir);
    const cached = pageCache.get(key);
    if (cached !== undefined) return cached;
    let page = "";
    try {
      page = fs.readFileSync(path.join(key, "dashboard", "dashboard.html"), "utf8");
    } catch {
      page = "";
    }
    const result = page.trim() === "" ? DASHBOARD_PAGE_FALLBACK : page;
    pageCache.set(key, result);
    return result;
  } catch {
    return DASHBOARD_PAGE_FALLBACK;
  }
}

/** Drop one cached page, or all of them (lifecycle cleanup). */
export function clearDashboardPageCache(pkgDir?: string): void {
  try {
    if (pkgDir === undefined) pageCache.clear();
    else pageCache.delete(typeof pkgDir === "string" ? pkgDir : String(pkgDir));
  } catch {
    // cache clearing never throws
  }
}

export type DashboardDelivery = "steer" | "queue" | null;

export interface DashboardStartContext {
  sessionID: string;
  delivery?: DashboardDelivery;
}

export interface DashboardNotifyContext {
  sessionID?: string;
  delivery?: DashboardDelivery;
}

export interface DashboardLifecycleDeps {
  getDeckDir(): string;
  getPort(): number;
  /** Page string (index reads it once) or a getter. */
  getPage: string | (() => string);
  autoOpen: boolean;
  openBrowser(url: string): boolean;
  notify(text: string, context?: DashboardNotifyContext): Promise<void> | void;
  /** Test injection; defaults to the real `createDashboard`. */
  create?: typeof createDashboard;
}

export interface DashboardLifecycle {
  /** Explicit `dashboard on`; idempotent, never throws. */
  start(context?: DashboardStartContext): Promise<string | null>;
  /** Explicit `dashboard off`; idempotent, never throws. */
  stop(): void;
  url(): string | null;
  /** False when the served URL belongs to another session (same BUILD reuse). */
  owned(): boolean;
  /** Plugin cleanup: stop + page cache clear. */
  cleanup(): void;
}

function pageOf(deps: DashboardLifecycleDeps): string {
  try {
    const value = typeof deps.getPage === "function" ? deps.getPage() : deps.getPage;
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

async function safeNotify(
  deps: DashboardLifecycleDeps,
  text: string,
  context?: DashboardStartContext,
): Promise<void> {
  try {
    await deps.notify(text, context);
  } catch {
    // notification is best effort
  }
}

export function createDashboardLifecycle(deps: DashboardLifecycleDeps): DashboardLifecycle {
  let dashboard: DashboardHandle | null = null;
  try {
    const page = pageOf(deps);
    const create = deps.create ?? createDashboard;
    dashboard = create({
      getDeckDir: deps.getDeckDir,
      getPort: deps.getPort,
      getPage: () => page,
    } satisfies DashboardOptions);
  } catch {
    dashboard = null;
  }

  const currentUrl = (): string | null => {
    try {
      return dashboard?.url() ?? null;
    } catch {
      return null;
    }
  };

  const isOwned = (): boolean => {
    try {
      return dashboard?.owned?.() ?? true;
    } catch {
      return true;
    }
  };

  return {
    async start(context?: DashboardStartContext): Promise<string | null> {
      try {
        if (dashboard === null) {
          await safeNotify(deps, "Dashboard unavailable.", context);
          return null;
        }
        const before = currentUrl();
        const url = await dashboard.start();
        if (url === null || url === "") {
          await safeNotify(deps, "Dashboard unavailable.", context);
          return null;
        }
        await safeNotify(
          deps,
          isOwned() ? `Dashboard: ${url}` : `Dashboard: ${url} (detached — owned by another session).`,
          context,
        );
        if (deps.autoOpen && (before === null || before !== url)) {
          try {
            deps.openBrowser(url);
          } catch {
            // xdg-open missing etc.; the URL is still shown
          }
        }
        return url;
      } catch {
        await safeNotify(deps, "Dashboard unavailable.", context);
        return null;
      }
    },
    stop(): void {
      try {
        dashboard?.stop();
      } catch {
        // stop is idempotent/best effort
      }
    },
    url(): string | null {
      return currentUrl();
    },
    owned(): boolean {
      return isOwned();
    },
    cleanup(): void {
      try {
        dashboard?.stop();
      } catch {
        // cleanup never throws
      }
      clearDashboardPageCache();
    },
  };
}
