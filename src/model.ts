/**
 * Model references for the builder — a pure module.
 *
 * `builderModel` is stored as `provider/model[#variant]` in
 * `~/.compagnon/config.json`. The same reference is accepted by
 * `session.create({ model })` / `switchModel` and matches the SDK
 * `{ providerID, id, variant? }` shape. No I/O, never throws.
 */

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

/**
 * Parse `provider/model[#variant]`. The provider is everything before the
 * FIRST `/` and the model is the rest, because model IDs may contain `/`
 * (`openrouter/mistralai/...`). The variant is after the LAST `#`.
 * Returns `null` for anything that is not a usable reference.
 */
export function parseModelRef(raw: unknown): ModelRef | null {
  try {
    if (typeof raw !== "string") return null;
    const value = raw.trim();
    if (value === "") return null;
    const slash = value.indexOf("/");
    if (slash <= 0 || slash === value.length - 1) return null;
    const providerID = value.slice(0, slash);
    let id = value.slice(slash + 1);
    let variant: string | undefined;
    const hash = id.lastIndexOf("#");
    if (hash >= 0) {
      variant = id.slice(hash + 1);
      id = id.slice(0, hash);
    }
    if (providerID === "" || id === "" || (variant !== undefined && variant === "")) return null;
    return { providerID, id, ...(variant !== undefined ? { variant } : {}) };
  } catch {
    return null;
  }
}

/** Canonical `provider/model[#variant]`; empty string when absent/invalid. */
export function formatModelRef(ref: ModelRef | null | undefined): string {
  try {
    if (ref === null || ref === undefined) return "";
    if (typeof ref.providerID !== "string" || ref.providerID === "") return "";
    if (typeof ref.id !== "string" || ref.id === "") return "";
    const base = `${ref.providerID}/${ref.id}`;
    return typeof ref.variant === "string" && ref.variant !== "" ? `${base}#${ref.variant}` : base;
  } catch {
    return "";
  }
}
