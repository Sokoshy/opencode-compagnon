/**
 * Global settings persistence for pi-compagnon — a pure module.
 *
 * Owns `~/.compagnon/opencode/config.json`: defaults, tolerant load, atomic save.
 * Shared by the gate, the dial and the mode commands (tasks/decisions.md D13).
 *
 * Contract: README §Configuration, doc/03 §Deux emplacements,
 * doc/05-DIAL-ET-GATE.md (defaults), doc/06 (dashboard port).
 * Constraints (doc/09): pure — `node:*` built-ins only, no pi/TypeBox import,
 * and never throws: learning must never prevent a coding session from starting.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** `~/.compagnon/` parent directory name (cross-project state). */
export const LEARN_BUILD_DIR_NAME = ".compagnon";
/** Per-harness subdirectory; keeps Pi and OpenCode settings/deck apart. */
export const HOST_DIR_NAME = "opencode";
/** Settings file inside the global directory. */
export const CONFIG_FILE_NAME = "config.json";

export type CompagnonGate = "on" | "off";
export type CompagnonMode = "sidecar" | "inline" | "light" | "off";
export type CompagnonWorktree = "auto" | "on" | "off";

export interface CompagnonDashboardConfig {
  port: number;
}

export interface CompagnonConfig {
  /** Autonomy dial, 0-5 (doc/05). */
  level: number;
  /** Approval gate: read-only by default, writes blocked when armed. */
  gate: CompagnonGate;
  /** Where teaching happens: sidecar chat, inline, light, off. */
  mode: CompagnonMode;
  /** Builder model as `provider/model[#variant]`; empty inherits the parent. */
  builderModel: string;
  /** `auto` = active learning profile only; `on`/`off` override. */
  builderWorktree: CompagnonWorktree;
  /** Local dashboard behaviour. */
  dashboard: CompagnonDashboardConfig;
}

export const LEVEL_MIN = 0;
export const LEVEL_MAX = 5;
export const DEFAULT_LEVEL = 1;
export const DEFAULT_PORT = 4747;

const GATES: readonly CompagnonGate[] = ["on", "off"];
const MODES: readonly CompagnonMode[] = ["sidecar", "inline", "light", "off"];
const WORKTREES: readonly CompagnonWorktree[] = ["auto", "on", "off"];

/** `~/.compagnon/opencode` (dirname only; the directory may not exist yet). */
export function compagnonDir(): string {
  return path.join(os.homedir(), LEARN_BUILD_DIR_NAME, HOST_DIR_NAME);
}

/** Pre-isolation `~/.compagnon`; read only for the one-time migration. */
export function legacyCompagnonDir(): string {
  return path.join(os.homedir(), LEARN_BUILD_DIR_NAME);
}

/** Settings file path (`~/.compagnon/opencode/config.json`). */
export function configFilePath(): string {
  return path.join(compagnonDir(), CONFIG_FILE_NAME);
}

/** Global learner profile (`~/.compagnon/opencode/learner.md`), shared by projects. */
export function learnerProfilePath(): string {
  return path.join(compagnonDir(), "learner.md");
}

/**
 * Copy the old shared global files into this harness's directory once.
 * The legacy directory is left untouched; a marker prevents re-migration
 * after the user deliberately deletes the host directory.
 */
export function migrateLegacyGlobalDir(): void {
  const dir = compagnonDir();
  const legacy = legacyCompagnonDir();
  const marker = path.join(legacy, `.migrated-${HOST_DIR_NAME}`);
  const files = ["config.json", "deck.json", "concepts.json"];
  try {
    if (fs.existsSync(marker) || !fs.existsSync(legacy)) return;

    // Host dir already exists (created by an older run): fill only the files
    // that are missing, never overwrite host state.
    if (fs.existsSync(dir)) {
      for (const name of files) {
        const src = path.join(legacy, name);
        const dst = path.join(dir, name);
        if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
        const tmp = `${dst}.migrate-${process.pid}-${Date.now()}`;
        try {
          fs.copyFileSync(src, tmp);
          fs.renameSync(tmp, dst);
        } catch {
          try {
            fs.rmSync(tmp, { force: true });
          } catch {
            // Best effort: a stray temp file is inert.
          }
        }
      }
      fs.writeFileSync(marker, `${new Date().toISOString()}\n`, "utf8");
      return;
    }

    // Fresh host dir: stage all existing legacy files, then rename into place.
    const tmp = `${dir}.migrate-${process.pid}-${Date.now()}`;
    fs.mkdirSync(tmp, { recursive: true });
    let copied = false;
    try {
      for (const name of files) {
        const src = path.join(legacy, name);
        if (!fs.existsSync(src)) continue;
        fs.copyFileSync(src, path.join(tmp, name));
        copied = true;
      }
      if (!copied) {
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.writeFileSync(marker, `${new Date().toISOString()}\n`, "utf8");
        return;
      }
      fs.renameSync(tmp, dir);
    } catch (error) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw error;
    }
    fs.writeFileSync(marker, `${new Date().toISOString()}\n`, "utf8");
  } catch {
    // A broken migration must never prevent a session from starting.
  }
}

/** Engine defaults; a fresh install needs no config file at all. */
export function defaultConfig(): CompagnonConfig {
  return {
    level: DEFAULT_LEVEL,
    gate: "off",
    mode: "sidecar",
    builderModel: "",
    builderWorktree: "auto",
    dashboard: { port: DEFAULT_PORT },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  return allowed.includes(normalized as T) ? (normalized as T) : fallback;
}

/** Integers inside [min, max]; anything else keeps the default. */
function pickInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback;
  return value >= min && value <= max ? value : fallback;
}

/**
 * Merge unknown JSON into a valid config, field by field, over the defaults:
 * a missing, mistyped or out-of-range field keeps its default rather than
 * failing the whole file.
 */
export function normalizeConfig(raw: unknown): CompagnonConfig {
  const defaults = defaultConfig();
  if (!isRecord(raw)) return defaults;
  const dashboard = isRecord(raw.dashboard) ? raw.dashboard : {};
  return {
    level: pickInt(raw.level, LEVEL_MIN, LEVEL_MAX, defaults.level),
    gate: pickEnum<CompagnonGate>(raw.gate, GATES, defaults.gate),
    mode: pickEnum<CompagnonMode>(raw.mode, MODES, defaults.mode),
    builderModel: typeof raw.builderModel === "string" ? raw.builderModel.trim() : defaults.builderModel,
    // Legacy boolean configs keep their meaning; invalid values fall back to auto.
    builderWorktree:
      typeof raw.builderWorktree === "boolean"
        ? raw.builderWorktree
          ? "on"
          : "off"
        : pickEnum<CompagnonWorktree>(raw.builderWorktree, WORKTREES, defaults.builderWorktree),
    dashboard: {
      port: pickInt(dashboard.port, 1, 65535, defaults.dashboard.port),
    },
  };
}

/** Settings from disk; absent, unreadable, corrupt or partial → defaults. */
export function loadConfig(): CompagnonConfig {
  migrateLegacyGlobalDir();
  try {
    // Editors on Windows (and some tools) prepend a UTF-8 BOM; JSON.parse rejects it.
    const text = fs.readFileSync(configFilePath(), "utf8").replace(/^\uFEFF/, "");
    return normalizeConfig(JSON.parse(text));
  } catch {
    return defaultConfig();
  }
}

/**
 * Load, apply a shallow patch and save in one step. Returns `false` when the
 * write fails, so callers can report it instead of trusting a silent save.
 */
export function updateConfig(patch: Partial<CompagnonConfig>): boolean {
  return saveConfig({ ...loadConfig(), ...patch });
}

/**
 * Persist settings atomically (write a sibling temp file, then rename) and
 * create the directory when needed. Returns `false` instead of throwing.
 */
export function saveConfig(cfg: CompagnonConfig): boolean {
  const dir = compagnonDir();
  const file = path.join(dir, CONFIG_FILE_NAME);
  const tmp = path.join(dir, `.${CONFIG_FILE_NAME}.${process.pid}.${Date.now()}.tmp`);
  let created = false;
  try {
    const data = `${JSON.stringify(normalizeConfig(cfg), null, 2)}\n`;
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(tmp, "w", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, data, "utf8");
      // Flush before the rename so a crash cannot leave an empty config.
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
        // Best effort: the temp file is ignored unless it is named config.json.
      }
    }
    return false;
  }
}
