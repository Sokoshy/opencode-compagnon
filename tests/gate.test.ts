/**
 * Gate × dial — levels 0-5 × write tools × bash patterns, and the level 3+
 * shape-check composition (doc/05-DIAL-ET-GATE.md, doc/10 §Phase 2:
 * "`level 3` → tout write deny").
 *
 * `decide()` (extensions/gate.ts) knows the approval polarity and nothing
 * about the level; `extensions/dial.ts` knows the levels and the shape-check
 * and nothing about the gate. The wiring lives in `extensions/index.ts`, so
 * these tests exercise the two bricks AND the composition helper below, which
 * states the composition rule the wiring must implement:
 *
 *   level 0 (⇔ mode off) → learning is off, no checkpoints: nothing is gated.
 *   levels 1-2           → the gate alone (approval polarity).
 *   levels ≥ 3           → the gate, THEN the shape-check on the added text:
 *                          an approval (and a `ship`) never overrides the level.
 *                          The bash/powershell, copy/move and undo_last_change
 *                          early-returns of index.ts are glue, mirrored and
 *                          exercised separately (`wiringGuard`, keep in sync).
 * Run: `node --test tests/gate.test.ts`
 */

import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MUTATION_BUDGET,
  WRITE_TOOLS,
  approveStep,
  createGateState,
  decide,
  isBashMutating,
  analyzeBashCommand,
  ship,
} from "../src/gate.ts";
import type { GateState } from "../src/gate.ts";
import {
  LEVELS,
  SHAPE_MAX_FILE_LINES,
  SHAPE_MAX_STATEMENTS,
  levelSpec,
  levelZeroIsModeOff,
  syncLevelMode,
  isValidLevel,
  shapeCheckAddedText,
} from "../src/dial.ts";

const PKG_DIR = path.resolve(import.meta.dirname, "..");
const NOW = 1_800_000_000_000; // fixed clock: ship windows are deterministic

/** Throw-away project root: no `.git`, so nothing here is a gate-exempt path. */
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), "compagnon-gate-dial-"));
after(() => fs.rmSync(CWD, { recursive: true, force: true }));

/** Every tool the gate blocks when armed (doc/05), bash included. */
const TOOLS = [
  "write",
  "edit",
  "replace",
  "insert",
  "copy",
  "move",
  "undo_last_change",
  "bash",
] as const;
type Tool = (typeof TOOLS)[number];

const LEVEL_NUMBERS = [0, 1, 2, 3, 4, 5] as const;

// ---------------------------------------------------------------------------
// Fixtures: a skeleton (allowed at level 3) and a filled body (denied)
// ---------------------------------------------------------------------------

/** Honest level-3 scaffold: signatures + `À COMPLÉTER`, no logic. */
const SKELETON_TS = [
  "export interface Order {",
  "  id: string;",
  "}",
  "",
  "export function total(order: Order): number {",
  "  // À COMPLÉTER (à toi) : additionne les lignes de la commande",
  "}",
  "",
  "export function load(id: string): Promise<Order> {",
  '  throw new Error("not implemented");',
  "}",
].join("\n");

/** What the learner is supposed to write: 5 consecutive statements in a body. */
const BODY_TS = [
  "export function total(order: Order): number {",
  "  let sum = 0;",
  "  for (const line of order.lines) {",
  "    sum += line.price * line.quantity;",
  "  }",
  "  sum = Math.round(sum * 100) / 100;",
  "  log.debug('total', sum);",
  "  return sum;",
  "}",
].join("\n");

/** A `.json` config of exactly `count` lines (doc/05: level 3 allows config). */
function jsonConfig(count: number): string {
  const body = Array.from({ length: count - 2 }, (_, i) => `  "key${i}": ${i}`);
  return ["{", ...body, "}"].join("\n");
}

interface WriteInput {
  path?: string;
  content?: string;
  /** hashline tools add `text` / `replacement` (mirror of index.ts). */
  text?: string;
  replacement?: string;
  /** legacy `edit` shape: the added text lives in edits[].newText. */
  edits?: Array<{ oldText?: string; newText?: string }>;
  command?: string;
  [key: string]: unknown;
}

function inputFor(tool: Tool, content: string): WriteInput {
  if (tool === "bash") return { command: "rm -rf build" }; // representative mutation
  return { path: path.join(CWD, "src", "app.ts"), content };
}

// ---------------------------------------------------------------------------
// Composition helper (the rule extensions/index.ts implements)
// ---------------------------------------------------------------------------

interface ComposedDecision {
  allow: boolean;
  reason?: string;
  /** which brick made the call — useful in assertion messages */
  from: "level0" | "gate" | "shape" | "none";
}

/** Extension the dial judges on (mirror of the `lastIndexOf(".")` slice in index.ts). */
function codeExtension(filePath: string | undefined): string {
  const p = filePath ?? "";
  const dot = p.lastIndexOf(".");
  return dot >= 0 ? p.slice(dot).toLowerCase() : "";
}

/**
 * The text a call adds — mirror of the collection in `extensions/index.ts`
 * (write `content`, hashline `text`, replace_match `replacement`, legacy
 * `edit` → `edits[].newText`). Maintenir en sync avec index.ts.
 */
function collectAddedText(input: WriteInput): string {
  const added: string[] = [];
  const push = (value: unknown): void => {
    if (typeof value === "string") added.push(value);
  };
  push(input.content);
  push(input.text);
  push(input.replacement);
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (edit && typeof edit === "object") push(edit.newText);
    }
  }
  return added.join("\n");
}

function composedDecide(
  state: GateState,
  level: number,
  toolName: string,
  input: WriteInput,
  now = NOW,
): ComposedDecision {
  // Level 0 ⇔ mode off (doc/05): learning disabled, no checkpoints, so this
  // composition leaves the gate out — the dial has nothing to protect there.
  // Known, ARBITRATED divergence: the real wiring never consults the level in
  // the gate, so at level 0 an armed gate still blocks unapproved writes
  // (p2a report §5.2, p2b report C4 — fail-closed, left as is by the
  // orchestrator). Everything else below follows index.ts exactly.
  if (level === 0) return { allow: true, from: "level0" };

  // Handler #1 (registered first): the gate. `decide()` owns the approval
  // polarity, the budget and the ship window — `ship` disarms THIS handler.
  const decision = decide(state, toolName, input, { cwd: CWD, pkgDir: PKG_DIR, now });
  if (decision.block) return { allow: false, reason: decision.reason, from: "gate" };

  // Handler #2: the dial's shape-check, on the added text only. It knows
  // nothing about `ship`: the real handler has no `isShipped()` early-return
  // (audit p2b B5), so level ≥ 3 wins over every escape hatch ("neither an
  // approval, nor a ship window lifts the level protection"). The
  // bash/powershell, copy/move and undo_last_change early-returns of index.ts
  // are glue: they are mirrored and tested separately below (`wiringGuard`).
  if (level >= 3) {
    const addedText = collectAddedText(input);
    if (addedText.trim() !== "") {
      const shape = shapeCheckAddedText(addedText, codeExtension(input.path));
      if (!shape.ok) return { allow: false, reason: shape.reason, from: "shape" };
    }
  }
  return { allow: true, from: "none" };
}

function armedGate(): GateState {
  return createGateState(true);
}

function approvedGate(): GateState {
  const state = armedGate();
  approveStep(state);
  assert.equal(state.budget, MUTATION_BUDGET);
  return state;
}

function shippedGate(): GateState {
  const state = armedGate();
  ship(state, 5, "urgent hotfix", NOW);
  return state;
}

/** Every gate deny must name both escape hatches (doc/05: "deny qui cite toujours les échappatoires"). */
function assertGateReason(reason: string | undefined, label: string): void {
  assert.ok(reason, `${label}: deny without a reason`);
  assert.match(reason, /checkpoint/i, `${label}: reason does not name the checkpoint: ${reason}`);
  assert.match(reason, /\/compagnon ship/i, `${label}: reason does not name /compagnon ship: ${reason}`);
  assert.match(reason, /\/compagnon gate off/i, `${label}: reason does not name /compagnon gate off: ${reason}`);
}

/** Every shape-check deny must cite the level and the hint ladder (doc/05). */
function assertShapeReason(reason: string | undefined, label: string): void {
  assert.ok(reason, `${label}: shape deny without a reason`);
  assert.match(reason, /level 3\+/i, `${label}: reason does not cite the level: ${reason}`);
  assert.match(reason, /hint ladder/i, `${label}: reason does not cite the hint ladder: ${reason}`);
}

// ---------------------------------------------------------------------------
// Dial data (doc/05 table)
// ---------------------------------------------------------------------------

test("dial: LEVELS holds the six doc/05 levels with their specs", () => {
  assert.deepEqual(Object.keys(LEVELS).map(Number).sort(), [0, 1, 2, 3, 4, 5]);
  for (const n of LEVEL_NUMBERS) {
    const spec = LEVELS[n];
    assert.ok(spec, `level ${n} missing`);
    assert.equal(spec.n, n);
    for (const field of ["name", "aiWrites", "humanWrites", "checkpoints"] as const) {
      assert.equal(typeof spec[field], "string", `level ${n} ${field}`);
      assert.ok(spec[field].trim() !== "", `level ${n} ${field} is empty`);
    }
  }
  // Semantics that the rest of the package reads (doc/05, verbatim).
  assert.equal(LEVELS[0].name, "off");
  assert.match(LEVELS[0].checkpoints, /aucun/i);
  assert.equal(LEVELS[1].n, 1); // default level
  assert.match(LEVELS[2].aiWrites, /À COMPLÉTER/);
  assert.match(LEVELS[2].humanWrites, /trous/i);
  assert.match(LEVELS[3].humanWrites, /corps/i);
  assert.match(LEVELS[3].aiWrites, /squelettes/i);
  assert.match(LEVELS[3].aiWrites, /config/i);
  assert.match(LEVELS[3].checkpoints, /squelette/i);
  assert.match(LEVELS[4].aiWrites, /exemples courts/i);
  assert.match(LEVELS[5].aiWrites, /rien/i);
  assert.match(LEVELS[5].checkpoints, /drills/i);
});

test("dial: isValidLevel / levelSpec clamp 0-5 and never throw on garbage", () => {
  for (const n of LEVEL_NUMBERS) assert.equal(isValidLevel(n), true, `level ${n}`);
  for (const n of [-1, 6, 1.5, NaN, Infinity, -Infinity]) {
    assert.equal(isValidLevel(n), false, `invalid level ${n}`);
  }
  assert.equal(levelSpec(-7).n, 0);
  assert.equal(levelSpec(0).n, 0);
  assert.equal(levelSpec(3).n, 3);
  assert.equal(levelSpec(5).n, 5);
  assert.equal(levelSpec(9).n, 5);
  assert.equal(levelSpec(3.9).n, 3);
  // corrupted config → the default level, never a broken spec
  assert.equal(levelSpec(NaN).n, 1);
  assert.equal(levelSpec(Infinity).n, 1);
});

test("dial: level 0 ⇔ mode off (doc/05 coherence)", () => {
  assert.equal(levelZeroIsModeOff(0, "off"), true);
  assert.equal(levelZeroIsModeOff(1, "sidecar"), true);
  assert.equal(levelZeroIsModeOff(5, "inline"), true);
  assert.equal(levelZeroIsModeOff(2, "light"), true);
  // inconsistent pairs
  assert.equal(levelZeroIsModeOff(0, "sidecar"), false);
  assert.equal(levelZeroIsModeOff(3, "off"), false);
  assert.equal(levelZeroIsModeOff(3, "OFF"), false);
  // out-of-scale level: nothing claimed
  assert.equal(levelZeroIsModeOff(-1, "off"), false);
  assert.equal(levelZeroIsModeOff(9, "sidecar"), false);
  assert.equal(levelZeroIsModeOff(NaN, "off"), false);
});

test("dial: shape-check thresholds are the documented defaults", () => {
  assert.equal(SHAPE_MAX_STATEMENTS, 3);
  assert.equal(SHAPE_MAX_FILE_LINES, 40);
});

// ---------------------------------------------------------------------------
// Shape-check unit behaviour (levels ≥ 3 policy, no level argument)
// ---------------------------------------------------------------------------

test("shape-check: skeletons with the allowed markers pass", () => {
  const cases: Array<[string, string]> = [
    [SKELETON_TS, ".ts"],
    ["export function add(a: number, b: number): number {\n  // À COMPLÉTER (à toi)\n}", ".ts"],
    ["export function add(a: number, b: number): number {\n  TODO\n}", ".ts"],
    ["export function add(a: number, b: number): number {\n  FIXME: gérer les négatifs\n}", ".ts"],
    ['export function add(a: number, b: number): number {\n  throw new Error("not implemented");\n}', ".ts"],
    ["def total(lines):\n    pass\n", ".py"],
    ["def total(lines):\n    ...\n", ".py"],
    ["class Order:\n    def total(self) -> int:\n        ...\n", ".py"],
    // exactly SHAPE_MAX_STATEMENTS statements in a body is still a skeleton
    ["export function f(): number {\n  const a = 1;\n  const b = 2;\n  return a + b;\n}", ".ts"],
    // an empty diff, an empty file
    ["", ".ts"],
    ["\n\n\n", ".ts"],
  ];
  for (const [text, ext] of cases) {
    const result = shapeCheckAddedText(text, ext);
    assert.equal(result.ok, true, `expected allow for ${ext}:\n${text}\n${result.reason ?? ""}`);
    assert.equal(result.suspiciousBlocks, 0);
    assert.equal(result.reason, undefined);
  }
});

test("shape-check: a body of more than SHAPE_MAX_STATEMENTS statements is denied", () => {
  const result = shapeCheckAddedText(BODY_TS, ".ts");
  assert.equal(result.ok, false);
  assert.ok(result.suspiciousBlocks >= 1);
  assertShapeReason(result.reason, "ts body");
  // languages without braces (indentation-delimited bodies)
  const py = [
    "def total(order):",
    "    sum = 0",
    "    for line in order:",
    "        sum += line.price * line.quantity",
    "        sum = round(sum, 2)",
    "    log(sum)",
    "    return sum",
  ].join("\n");
  const pyResult = shapeCheckAddedText(py, ".py");
  assert.equal(pyResult.ok, false, "python body must be caught");
  assertShapeReason(pyResult.reason, "python body");
});

test("shape-check: a statement run that opens no body is an insertion, not a file (B4)", () => {
  // doc/05 protects the BODIES. Text that opens no body cannot be a whole
  // skeleton file: it can only be an insertion into an existing body
  // (replace/edit), the camouflage vector of audit p2b B4. A run of statements
  // is therefore judged by the body budget itself.
  const run = (n: number): string => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join("\n");
  assert.equal(shapeCheckAddedText(run(SHAPE_MAX_STATEMENTS), ".ts").ok, true, "3 statements still pass");
  const over = shapeCheckAddedText(run(SHAPE_MAX_STATEMENTS + 1), ".ts");
  assert.equal(over.ok, false);
  assert.equal(over.suspiciousBlocks, 1);
  assert.match(over.reason ?? "", /Added statements without a frame/);
  const ten = shapeCheckAddedText(run(10), ".ts");
  assert.equal(ten.ok, false);
  assertShapeReason(ten.reason, "ten statements without a frame");
});

test("shape-check: markup/config is judged by added line count only", () => {
  assert.equal(shapeCheckAddedText(jsonConfig(30), ".json").ok, true);
  assert.equal(shapeCheckAddedText(jsonConfig(SHAPE_MAX_FILE_LINES), ".md").ok, true);
  const over = shapeCheckAddedText(jsonConfig(SHAPE_MAX_FILE_LINES + 1), ".json");
  assert.equal(over.ok, false);
  assert.equal(over.suspiciousBlocks, 1);
  assertShapeReason(over.reason, "json over the line cap");
  assert.equal(shapeCheckAddedText(jsonConfig(60), ".json").ok, false);
  // extension may come with a dot, without one, or with a path attached
  assert.equal(shapeCheckAddedText(jsonConfig(60), "json").ok, false);
  assert.equal(shapeCheckAddedText(jsonConfig(60), "config/app.json").ok, false);
  // blank lines do not count as content
  const padded = jsonConfig(20) + "\n".repeat(40);
  assert.equal(shapeCheckAddedText(padded, ".json").ok, true);
});

test("shape-check: never throws, never denies on non-string input", () => {
  for (const value of [undefined, null, 42, {}, []] as unknown[]) {
    const result = shapeCheckAddedText(value as string, ".ts");
    assert.equal(result.ok, true);
    assert.equal(result.suspiciousBlocks, 0);
  }
  const odd = shapeCheckAddedText("function f() {\n  { { {", "");
  assert.equal(typeof odd.ok, "boolean"); // no throw, whatever the verdict
});

// ---------------------------------------------------------------------------
// Regressions from audit p2b — B3 (shape blind spots) and B4 (insertion)
// ---------------------------------------------------------------------------

test("shape-check B3: statement counting closes the audited blind spots", () => {
  const denied: Array<[string, string, string]> = [
    [
      "one-liner TS dense (4 statements on one line)",
      "export function total(o){let s=0;for(const l of o.lines){s+=l.price*l.qty}return s}",
      ".ts",
    ],
    ["one-liner with four calls", "function f(){a();b();c();d();}", ".ts"],
    ["Python def one-liner", "def total(o): return sum(l.price*l.qty for l in o.lines)", ".py"],
    [
      "Python def one-liner, several statements",
      "def total(o): s=0; [s:=s+l.price*l.qty for l in o.lines]; return s",
      ".py",
    ],
    [
      "SQL stored procedure (BEGIN…END)",
      [
        "CREATE PROCEDURE total(IN o INT)",
        "BEGIN",
        "  DECLARE s INT;",
        "  SET s = 0;",
        "  SELECT SUM(price*qty) INTO s FROM lines WHERE oid = o;",
        "  UPDATE orders SET total = s WHERE id = o;",
        "  INSERT INTO log VALUES (o, s);",
        "  DELETE FROM tmp WHERE oid = o;",
        "END",
      ].join("\n"),
      ".sql",
    ],
    [
      "template literal that carries code",
      "const payload = `for(const l of o){s+=l.price*l.qty};cache.set(o.id,s);notify(o.id);`\neval(payload);",
      ".ts",
    ],
  ];
  for (const [label, text, ext] of denied) {
    const result = shapeCheckAddedText(text, ext);
    assert.equal(result.ok, false, `${label} must be denied`);
    assert.ok(result.suspiciousBlocks >= 1, label);
    assertShapeReason(result.reason, label);
  }

  const allowed: Array<[string, string, string]> = [
    ["skeleton with TODO", "export function total(o: Order): number {\n  TODO\n}", ".ts"],
    ["Python marker one-liner", "def total(o): pass", ".py"],
    ["inline template without code", "const label = `total: ${id}`;\nreturn label;", ".ts"],
    [
      "multi-line signature (continuation lines are not statements)",
      "def load(\n    path,\n) -> dict:\n    ...\n\ndef save(\n    path, data,\n) -> None:\n    pass\n",
      ".py",
    ],
    [
      "multi-line call / config table",
      'export const routes = defineRoutes([\n  get("/a", handlerA),\n  get("/b", handlerB),\n]);',
      ".ts",
    ],
    ["two statements inserted without a frame", "  a();\n  b();", ".ts"],
    ["three statements inserted without a frame", "  a();\n  b();\n  c();", ".ts"],
  ];
  for (const [label, text, ext] of allowed) {
    const result = shapeCheckAddedText(text, ext);
    assert.equal(result.ok, true, `${label} must pass: ${result.reason ?? ""}`);
  }
});

test("shape-check B3-6: a code blob inside a comment is an accepted blind spot", () => {
  // Documented in dial.ts: comments are not counted. The residual risk is
  // handled by the wiring, which denies shell edits of code files at level ≥ 3,
  // so de-commenting with `sed` is blocked there.
  const text = "export function f() {\n  // if(a){b();c();d();e();f();g();h();}\n}";
  assert.equal(shapeCheckAddedText(text, ".ts").ok, true);
});

test("shape-check B4: a 20-statement replace inside an existing body is denied", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => `  step${i}();`).join("\n");
  const result = shapeCheckAddedText(twenty, ".ts");
  assert.equal(result.ok, false);
  assert.equal(result.suspiciousBlocks, 1);
  assert.match(result.reason ?? "", /Added statements without a frame/);
  assertShapeReason(result.reason, "B4 20 statements");
});

// ---------------------------------------------------------------------------
// Matrix: level × tool (doc/10 §Phase 2)
// ---------------------------------------------------------------------------

test("matrix: gate armed without approval → every write tool is denied, whatever the level ≥ 1", () => {
  for (const level of LEVEL_NUMBERS) {
    for (const tool of TOOLS) {
      const state = armedGate();
      const result = composedDecide(state, level, tool, inputFor(tool, SKELETON_TS));
      const label = `level ${level} × ${tool}, no approval`;
      if (level === 0) {
        assert.equal(result.allow, true, `${label}: level 0 must not be gated`);
        assert.equal(result.from, "level0");
        assert.equal(state.budget, 0);
        continue;
      }
      assert.equal(result.allow, false, `${label}: must be denied`);
      assert.equal(result.from, "gate", label);
      assertGateReason(result.reason, label);
      assert.equal(state.budget, 0);
    }
  }
});

test("matrix: an approved step lets every write tool through at every level (skeleton content)", () => {
  for (const level of LEVEL_NUMBERS) {
    for (const tool of TOOLS) {
      const state = approvedGate();
      const result = composedDecide(state, level, tool, inputFor(tool, SKELETON_TS));
      const label = `level ${level} × ${tool}, approved`;
      assert.equal(result.allow, true, `${label}: ${result.reason ?? ""}`);
      // the gate consumes one mutation per allowed write, except when level 0
      // means it was never consulted
      assert.equal(state.budget, level === 0 ? MUTATION_BUDGET : MUTATION_BUDGET - 1, label);
    }
  }
});

test("matrix: an approval budget is finite — 10 mutations, then re-deny", () => {
  const state = approvedGate();
  for (let i = 1; i <= MUTATION_BUDGET; i++) {
    const result = composedDecide(state, 1, "write", inputFor("write", SKELETON_TS));
    assert.equal(result.allow, true, `mutation ${i} should be allowed`);
  }
  const blocked = composedDecide(state, 1, "write", inputFor("write", SKELETON_TS));
  assert.equal(blocked.allow, false, "the 11th mutation must be denied");
  assertGateReason(blocked.reason, "budget exhausted");
});

test("matrix: ship disarms the gate at every level without consuming the budget", () => {
  for (const level of LEVEL_NUMBERS) {
    for (const tool of TOOLS) {
      const state = shippedGate();
      const result = composedDecide(state, level, tool, inputFor(tool, SKELETON_TS));
      const label = `level ${level} × ${tool}, ship`;
      assert.equal(result.allow, true, `${label}: ${result.reason ?? ""}`);
      assert.equal(state.budget, 0, `${label}: ship must not consume manager budget`);
      assert.ok(state.shipUntil !== null && state.shipUntil > NOW, `${label}: ship window still armed`);
    }
  }
});

test("matrix: level 3+ denies a big body even with an approval (the approval does not override the level)", () => {
  for (const level of [3, 4, 5] as const) {
    for (const tool of TOOLS) {
      if (tool === "bash") continue; // the shape-check judges added FILE text
      const state = approvedGate();
      const result = composedDecide(state, level, tool, inputFor(tool, BODY_TS));
      const label = `level ${level} × ${tool}, big body + approval`;
      assert.equal(result.allow, false, `${label}: must be denied`);
      assert.equal(result.from, "shape", label);
      assertShapeReason(result.reason, label);
    }
  }
});

test("matrix: level 3+ denies a big body under ship too (ship disarms the gate, not the dial)", () => {
  for (const level of [3, 4, 5] as const) {
    const state = shippedGate();
    const result = composedDecide(state, level, "write", inputFor("write", BODY_TS));
    assert.equal(result.allow, false, `level ${level}: ship must not lift the shape-check`);
    assert.equal(result.from, "shape");
    assertShapeReason(result.reason, `level ${level} under ship`);
  }
});

test("matrix: levels 1-2 allow a big body with an approval (the shape-check starts at level 3)", () => {
  for (const level of [1, 2] as const) {
    for (const tool of TOOLS) {
      const state = approvedGate();
      const result = composedDecide(state, level, tool, inputFor(tool, BODY_TS));
      const label = `level ${level} × ${tool}, big body + approval`;
      assert.equal(result.allow, true, `${label}: ${result.reason ?? ""}`);
      assert.equal(result.from, "none");
    }
  }
});

test("matrix: level 3 allows a .json config of 30 lines and denies 60", () => {
  for (const level of [3, 4, 5] as const) {
    const configPath = path.join(CWD, "config.json");
    const small = approvedGate();
    const allowed = composedDecide(small, level, "write", { path: configPath, content: jsonConfig(30) });
    assert.equal(allowed.allow, true, `level ${level}: 30-line config must be allowed`);

    const big = approvedGate();
    const denied = composedDecide(big, level, "write", { path: configPath, content: jsonConfig(60) });
    assert.equal(denied.allow, false, `level ${level}: 60-line config must be denied`);
    assert.equal(denied.from, "shape");
    assertShapeReason(denied.reason, `level ${level} json 60`);
  }
});

test("matrix: level 3 skeleton with `À COMPLÉTER` is allowed with an approval", () => {
  const state = approvedGate();
  const result = composedDecide(state, 3, "write", inputFor("write", SKELETON_TS));
  assert.equal(result.allow, true);
  assert.equal(result.from, "none");
});

test("matrix: level 3+ denies a 20-statement replace with an approval and under ship (B4)", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => `  step${i}();`).join("\n");
  const replacePath = path.join(CWD, "src", "orders.ts");
  for (const state of [approvedGate(), shippedGate()]) {
    const result = composedDecide(state, 3, "replace", { path: replacePath, text: twenty });
    assert.equal(result.allow, false, "a 20-statement insertion must be denied");
    assert.equal(result.from, "shape");
    assertShapeReason(result.reason, "replace 20 statements");
  }
  // two statements in the same shape stay allowed: the dial is not a wall
  const allowed = composedDecide(approvedGate(), 3, "replace", { path: replacePath, text: "  a();\n  b();" });
  assert.equal(allowed.allow, true, allowed.reason ?? "");
});

test("matrix: level 3+ shape-checks every added-text channel (text, replacement, edits)", () => {
  const p = path.join(CWD, "src", "app.ts");
  const inputs: WriteInput[] = [
    { path: p, text: BODY_TS },
    { path: p, replacement: BODY_TS },
    { path: p, edits: [{ oldText: "TODO", newText: BODY_TS }] },
  ];
  for (const input of inputs) {
    const state = approvedGate();
    const result = composedDecide(state, 3, "edit", input);
    assert.equal(result.allow, false, `added text must be inspected: ${Object.keys(input).join(",")}`);
    assert.equal(result.from, "shape");
  }
});

// ---------------------------------------------------------------------------
// Wiring glue (mirror of extensions/index.ts, level ≥ 3 handler)
// The real early-returns live in `index.ts` (glue: not importable from a pure
// node test), so the rules are duplicated here — maintenir en sync avec index.ts.
// ---------------------------------------------------------------------------

/** Mirror of CODE_FILE_RE in extensions/index.ts — maintenir en sync. */
const WIRING_CODE_FILE_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|rb|cs|c|h|cpp|hpp|swift|kt|sql|php)(?=[\s"'`>|;),}]|$)/i;

/** Mirror of the level ≥ 3 early-returns of the dial handler in index.ts. */
function wiringGuard(toolName: string, input: WriteInput): { block: true; reason: string } | undefined {
  if (toolName === "bash" || toolName === "powershell") {
    const command = String(input.command ?? "");
    if (!command || !WIRING_CODE_FILE_RE.test(command)) return undefined;
    if (!isBashMutating(command)) return undefined;
    return { block: true, reason: "level 3+ shell command writes code" };
  }
  if (toolName === "undo_last_change") {
    // path-blind on purpose: undo can restore a body written before the level change
    return { block: true, reason: "level 3+ undo could restore reserved code" };
  }
  if (toolName === "copy" || toolName === "move") {
    if (!WIRING_CODE_FILE_RE.test(JSON.stringify(input ?? {}))) return undefined;
    return { block: true, reason: "level 3+ copy/move of a code file" };
  }
  return undefined;
}

test("wiring: level ≥ 3 denies shell commands that write a code file", () => {
  const denied = [
    "cat > src/app.ts <<'EOF'\nexport function f(){a();b();c();d();}\nEOF",
    "cp x .compagnon/evil.ts",
    "tee src/app.ts",
    "sed -i s/a/b/ src/app.ts",
    "mv legacy.ts src/app.ts",
  ];
  for (const command of denied) {
    const guard = wiringGuard("bash", { command });
    assert.ok(guard, `must be denied by the wiring: ${command}`);
    assert.match(guard.reason, /level 3\+/i);
  }
});

test("wiring: level ≥ 3 lets read-only shell and non-code targets alone", () => {
  const allowed = [
    "node --version", // interpreter without a script file
    "node --test tests/",
    "npm test",
    "git status",
    "grep -rn total src",
    "echo hi > .compagnon/notes.md", // writes notes, no code file named
  ];
  for (const command of allowed) {
    assert.equal(wiringGuard("bash", { command }), undefined, `must pass: ${command}`);
  }
});

test("wiring: level ≥ 3 denies copy/move of a code file and every undo", () => {
  for (const toolName of ["copy", "move"]) {
    assert.ok(wiringGuard(toolName, { path: path.join(CWD, "src", "app.ts") }), `${toolName} on code`);
    assert.equal(
      wiringGuard(toolName, { path: path.join(CWD, ".compagnon", "notes.md") }),
      undefined,
      `${toolName} on notes`,
    );
  }
  assert.ok(wiringGuard("undo_last_change", { path: path.join(CWD, "src", "app.ts") }));
  assert.ok(wiringGuard("undo_last_change", { path: path.join(CWD, ".compagnon", "notes.md") }));
  // the added-text tools are the dial's business, not this guard's
  assert.equal(wiringGuard("write", { path: path.join(CWD, "src", "app.ts"), content: BODY_TS }), undefined);
});

// ---------------------------------------------------------------------------
// Bash patterns (representative sample; the p1d audit covers the rest)
// ---------------------------------------------------------------------------

test("bash: read-only commands always pass and consume nothing", () => {
  const readOnly = [
    "ls -la",
    "cat README.md",
    "grep -rn total src",
    "find . -name '*.ts'",
    "git status",
    "git diff --stat",
    "git log --oneline -5",
    "node --test tests/",
    "npm test",
    "pwd && echo ok",
  ];
  for (const command of readOnly) {
    const state = armedGate();
    const result = decide(state, "bash", { command }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
    assert.equal(result.block, false, `read-only must pass: ${command}`);
    assert.equal(state.budget, 0, `read-only must not consume budget: ${command}`);
  }
});

test("bash: rm is denied without approval, allowed with it, re-denied at budget exhaustion", () => {
  const state = armedGate();
  const denied = decide(state, "bash", { command: "rm -rf build" }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
  assert.equal(denied.block, true);
  if (denied.block) assertGateReason(denied.reason, "rm without approval");

  approveStep(state);
  for (let i = 1; i <= MUTATION_BUDGET; i++) {
    const allowed = decide(state, "bash", { command: "rm -rf build" }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
    assert.equal(allowed.block, false, `mutation ${i} must be allowed`);
  }
  const exhausted = decide(state, "bash", { command: "rm -rf build" }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
  assert.equal(exhausted.block, true, "the 11th mutation must be denied");
  if (exhausted.block) assertGateReason(exhausted.reason, "budget exhausted");
});

test("bash: disguised writes are caught before execution", () => {
  const mutating = [
    "echo hi > /etc/motd",
    "cat file | tee /tmp/out",
    'bash -c "rm -rf /tmp/x"',
    "find . -name '*.log' -delete",
    "sed -i s/a/b/ src/app.ts",
    "git commit -m wip",
    "ln -s /etc/passwd ./pw",
    "npm install left-pad",
    "sudo tee /etc/x",
    "node -e \"require('fs').writeFileSync('x','y')\"",
    "echo $(rm -rf x)",
  ];
  for (const command of mutating) {
    const state = armedGate();
    const result = decide(state, "bash", { command }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
    assert.equal(result.block, true, `must be denied: ${command}`);
    if (result.block) assertGateReason(result.reason, command);
  }
});

test("bash: an exempt destination passes without spending the budget", () => {
  const state = armedGate();
  const result = decide(
    state,
    "bash",
    { command: "echo hi > .compagnon/notes.md" },
    { cwd: CWD, pkgDir: PKG_DIR, now: NOW },
  );
  assert.equal(result.block, false);
  assert.equal(state.budget, 0);
});

test("bash: ship allows mutations without budget, then re-arms when it expires", () => {
  const state = armedGate();
  ship(state, 5, "urgent hotfix", NOW);

  for (let i = 0; i < 3; i++) {
    const allowed = decide(state, "bash", { command: "rm -rf build" }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW + 60_000 });
    assert.equal(allowed.block, false, "ship must allow mutations");
    assert.equal(state.budget, 0, "ship must not consume the mutation budget");
  }

  const expired = decide(
    state,
    "bash",
    { command: "rm -rf build" },
    { cwd: CWD, pkgDir: PKG_DIR, now: NOW + 6 * 60_000 },
  );
  assert.equal(expired.block, true, "an expired ship must re-arm the gate");
  if (expired.block) assertGateReason(expired.reason, "ship expired");
  assert.equal(state.shipUntil, null, "the expired ship window is cleared");
});

test("bash: level 0 (mode off) leaves even mutations alone", () => {
  const state = armedGate();
  const result = composedDecide(state, 0, "bash", inputFor("bash", SKELETON_TS));
  assert.equal(result.allow, true);
  assert.equal(result.from, "level0");
  assert.equal(state.budget, 0);
});

test("gate: the write-tool set still matches doc/05", () => {
  const expected = [
    "write",
    "edit",
    "replace",
    "insert",
    "copy",
    "move",
    "undo_last_change",
    "powershell",
  ];
  for (const tool of expected) assert.ok(WRITE_TOOLS.has(tool), `${tool} must be gated`);
  for (const tool of ["read", "grep", "find", "ls", "codemode"]) {
    assert.equal(WRITE_TOOLS.has(tool), false, `${tool} must not be gated`);
  }
});

// ---------------------------------------------------------------------------
// Audit release : C1 (heredoc → stdin interpreter) + F2 (variable indirection)
// ---------------------------------------------------------------------------

test("audit C1: heredoc feeding a stdin interpreter is always mutating", () => {
	const vectors = [
		"bash <<'EOF'\ntouch /tmp/x\nEOF",
		"sh -s <<'EOF'\ntouch /tmp/x\nEOF",
		"python3 - <<'EOF'\nopen('/tmp/x','w')\nEOF",
		"node <<'EOF'\nrequire('fs').writeFileSync('/tmp/x','')\nEOF",
		"perl <<'EOF'\nprint 1\nEOF",
		"ruby <<'EOF'\nputs 1\nEOF",
		"/bin/bash <<EOF\necho x > /tmp/x\nEOF",
		"unknown-tool <<EOF\nanything\nEOF",
	];
	for (const v of vectors) {
		const a = analyzeBashCommand(v);
		assert.equal(a.mutating, true, `must be mutating: ${v.split("\n")[0]}`);
	}
});

test("audit C1: safe stdin readers keep their heredoc allowance", () => {
	assert.equal(analyzeBashCommand("cat <<'EOF'\nhello\nEOF").mutating, false);
	assert.equal(analyzeBashCommand("grep foo <<'EOF'\nbar\nEOF").mutating, false);
	assert.equal(analyzeBashCommand("jq . <<'EOF'\n{}\nEOF").mutating, false);
	// cat with a redirect stays denied (existing behavior, B-class)
	assert.equal(analyzeBashCommand("cat <<'EOF' > /tmp/app/x.ts\nhello\nEOF").mutating, true);
});

test("audit F2: unresolved variable indirection fails closed", () => {
	assert.equal(analyzeBashCommand("CMD=rm; $CMD -rf /tmp/x").mutating, true);
	assert.equal(analyzeBashCommand("${INTERCEPT:-rm} -rf /tmp/x").mutating, true);
	assert.equal(analyzeBashCommand("$TOOL --version").mutating, true);
});

// ---------------------------------------------------------------------------
// Audit externe F1 : `>& mot` n'est un fd-dup que si `mot` est un numéro.
// En bash `>& /etc/x` écrit le fichier (≡ `> /etc/x`).
// ---------------------------------------------------------------------------

test("audit F1: >& vers un nom de fichier = écriture (bypass corrigé)", () => {
	for (const c of [
		"echo hi >& /etc/x",
		"echo hi 1>& /etc/x",
		"echo hi 2>& /etc/x",
		"echo hi >>& /etc/x",
		"echo hi >& log.txt",
	]) {
		assert.equal(analyzeBashCommand(c).mutating, true, `doit être mutante : ${c}`);
	}
});

test("audit F1: les vrais fd-dup restent non mutants (non-régression)", () => {
	for (const c of ["echo hi 2>&1", "echo hi >&2", "echo hi 2>&-", "grep foo bar > /dev/null"]) {
		assert.equal(analyzeBashCommand(c).mutating, false, `ne doit pas être mutante : ${c}`);
	}
	assert.equal(analyzeBashCommand("echo hi &> /etc/x").mutating, true); // &> fichier
});

// ---------------------------------------------------------------------------
// Audit externe n°3 F1 : l'exemption de chemins doit être prouvée SEGMENT PAR
// SEGMENT. Un redirect exempt ne blanchit ni un mot mutant du même segment,
// ni un `rm` d'un autre segment (pool de cibles interdit).
// ---------------------------------------------------------------------------

test("audit n°3 F1: un redirect exempt ne blanchit JAMAIS un mot mutant", () => {
	for (const cmd of [
		"rm -rf /tmp/important > .compagnon/log.txt",
		"rm -rf /tmp/important 2> .compagnon/err.txt",
		"rm /tmp/a /tmp/b > .compagnon/l",
		"rm -rf /tmp/important > .compagnon/l; echo ok",
		"echo x > .compagnon/l; rm -rf /tmp/important",
		"echo x > .compagnon/l && rm -rf /tmp/important",
		"mv /tmp/important .compagnon/stolen",
		"cp /etc/passwd .compagnon/stolen",
		"rsync /tmp/important .compagnon/stolen",
	]) {
		const st = armedGate();
		const r = decide(st, "bash", { command: cmd }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
		assert.equal(r.block, true, `doit être bloqué : ${cmd}`);
		assert.equal(st.budget, 0, "aucun budget dépensé");
	}
});

test("audit n°3 F1: les exemptions légitimes tiennent (redirect pur, intra-zone)", () => {
	for (const cmd of [
		"echo hi > .compagnon/notes.md", // exemption d'origine
		"echo a > .compagnon/x; echo b > .compagnon/y", // compound tout-exempt
		"rm .compagnon/old.md", // cohérence nouvelle : rm DANS la zone
		"mkdir .compagnon/sub",
		"touch .compagnon/f",
		"mv .compagnon/a .compagnon/b", // sources ET destination intra-zone
		"chmod 755 .compagnon/f",
		"curl http://example.com -o .compagnon/x",
	]) {
		const st = armedGate();
		const r = decide(st, "bash", { command: cmd }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
		assert.equal(r.block, false, `doit passer sans budget : ${cmd}`);
		assert.equal(st.budget, 0);
	}
});

test("audit n°3 F3: syncLevelMode — le réglage posé gagne, l'autre suit", () => {
	// winner "level" : le mode suit le niveau
	let c = { level: 0, mode: "sidecar" };
	syncLevelMode(c, "level");
	assert.deepEqual(c, { level: 0, mode: "off" });
	c = { level: 3, mode: "off" };
	syncLevelMode(c, "level");
	assert.deepEqual(c, { level: 3, mode: "sidecar" });
	c = { level: 2, mode: "inline" }; // paire déjà cohérente → inchangée
	syncLevelMode(c, "level");
	assert.deepEqual(c, { level: 2, mode: "inline" });
	// winner "mode" : le niveau suit le mode
	c = { level: 0, mode: "inline" };
	syncLevelMode(c, "mode");
	assert.deepEqual(c, { level: 1, mode: "inline" });
	c = { level: 2, mode: "off" };
	syncLevelMode(c, "mode");
	assert.deepEqual(c, { level: 0, mode: "off" });
	c = { level: 2, mode: "light" };
	syncLevelMode(c, "mode");
	assert.deepEqual(c, { level: 2, mode: "light" });
	// l'invariant tient après chaque repair
	for (const [l, m] of [[0, "off"], [1, "sidecar"], [5, "inline"]] as const) {
		const p = { level: l, mode: m };
		syncLevelMode(p, "level");
		syncLevelMode(p, "mode");
		assert.ok(levelZeroIsModeOff(p.level, p.mode), `paire cohérente ${l}/${m}`);
	}
});

// ---------------------------------------------------------------------------
// Revue fix/review-findings — bypass fermés dans gate.ts
// ---------------------------------------------------------------------------

function decideBash(command: string) {
  const state = armedGate();
  const result = decide(state, "bash", { command }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
  return { state, result };
}

/** Refus explicite, sans consommer de budget. */
function assertBlocked(command: string): void {
  const { state, result } = decideBash(command);
  assert.equal(result.block, true, `doit être bloqué : ${command}`);
  assert.equal(state.budget, 0, `aucun budget dépensé : ${command}`);
  if (result.block) assertGateReason(result.reason, command);
}

/** Exemption de cible (`ALLOW` sans budget), pas une exemption de mot mutant. */
function assertAllowedExempt(command: string): void {
  const { state, result } = decideBash(command);
  assert.equal(result.block, false, `doit passer sans budget : ${command}`);
  assert.equal(state.budget, 0, `ne doit pas consommer de budget : ${command}`);
}

test("review 1: fonction/tableau/commentaire terminent (plus de boucle infinie)", () => {
  // Avant : `(` après un mot ne consommait rien → boucle infinie du scanner.
  for (const c of ["f() { echo x; }", "f() { rm -rf /tmp/x; }", "arr=(a b)", "a=(1 2); echo x"]) {
    assert.equal(analyzeBashCommand(c).mutating, true, `marqué conservateur : ${c}`);
  }
  for (const c of ["echo hi # ( > /tmp/x", "echo hi # rm -rf /tmp/x", "echo a#b"]) {
    assert.equal(analyzeBashCommand(c).mutating, false, `commentaire ignoré : ${c}`);
  }
});

test("review 2: substitution de commande comme mot de commande → mutant", () => {
  for (const c of [
    "$(printf rm) -rf /tmp/x",
    "`printf rm` -rf /tmp/x",
    '"$(printf rm)" -rf /tmp/x',
    '"`printf rm`" -rf /tmp/x',
    'cat <<< "$(rm -rf /tmp/x)"',
  ]) {
    assertBlocked(c);
  }
});

test("review 3: options attachées/groupées des interpréteurs → mutant", () => {
  for (const c of [
    "bash -ec 'rm -rf /tmp/x'",
    "sh -lc 'rm -rf /tmp/x'",
    "bash -xc 'rm -rf /tmp/x'",
    "python3 -c'import os'",
    "python3 -uc'import os'",
    "node --eval=require('fs')",
    "node -e'x'",
    "bun --eval=1",
    "perl -e'1'",
    "ruby -e'1'",
    "php -r'1'",
    "lua -e'1'",
  ]) {
    assertBlocked(c);
  }
});

test("review 4: write exempt puis exécution d'un script → refus", () => {
  const script = path.join(CWD, ".compagnon", "x.sh");
  const write = decide(armedGate(), "write", { path: script }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
  assert.equal(write.block, false, "l'écriture dans .compagnon reste exempte");
  for (const c of [
    "bash .compagnon/x.sh",
    "sh .compagnon/x.sh",
    "source .compagnon/x.sh",
    ". .compagnon/x.sh",
    "python3 .compagnon/x.py",
    "node .compagnon/x.js",
    "bash /tmp/outside.sh",
  ]) {
    assertBlocked(c);
  }
});

test("review 5: une redirection exempte ne blanchit pas un mutant sans cible", () => {
  for (const c of [
    "python3 -c 'import os' > .compagnon/log",
    "npm install > .compagnon/log",
    "make > .compagnon/log",
    "node -e 'x' > .compagnon/log",
    "dd if=x of=y > .compagnon/log",
    "patch < diff > .compagnon/log",
  ]) {
    assertBlocked(c);
  }
  // Redirection seule vers la zone : seuls les lecteurs sûrs la blanchissent.
  for (const c of [
    "echo hi > .compagnon/log",
    "printf x > .compagnon/log",
    "cat f > .compagnon/log",
    "ls > .compagnon/log",
    "> .compagnon/log",
  ]) {
    assertAllowedExempt(c);
  }
});

test("review 6: git -c / --config-env → mutant", () => {
  for (const c of [
    "git -c core.fsmonitor='sh -c \"rm -rf /tmp/x\"' status",
    "git -ccore.fsmonitor=evil status",
    "git --config-env=core.fsmonitor=evil status",
    "git --config-env core.fsmonitor evil status",
  ]) {
    assertBlocked(c);
  }
  assertAllowedExempt("git status");
});

test("review 7: xargs compare le basename des mots", () => {
  for (const c of [
    "xargs /bin/rm",
    "xargs -0 /bin/rm",
    "xargs /bin/sh -c 'rm x'",
    "xargs /usr/bin/mv x .compagnon/y",
  ]) {
    assertBlocked(c);
  }
  assertAllowedExempt("echo x | xargs grep y");
});

test("review 8: -t/--target-directory compte comme cible", () => {
  for (const c of [
    "cp --target-directory=/etc .compagnon/x",
    "cp -t /etc .compagnon/x",
    "mv -t /etc .compagnon/x",
    "ln -s -t /etc .compagnon/x",
  ]) {
    assertBlocked(c);
  }
  assertAllowedExempt("cp -t .compagnon .compagnon/x");
  assertAllowedExempt("mv --target-directory=.compagnon .compagnon/x");
});

test("review 9: sed w/W/e et -f → mutant", () => {
  for (const c of [
    "sed -n 's/a/b/w /etc/out' f",
    "sed 's/a/b/W /etc/out' f",
    "sed 's/a/b/e' f",
    "sed -f /tmp/script f",
    "sed -f -",
    "sed --file=/tmp/s f",
    "sed -e 'w /etc/x' f",
  ]) {
    assertBlocked(c);
  }
  assertAllowedExempt("sed -n 's/a/b/p' f");
  // `w`/`e` inside the regex are not sed commands.
  assertAllowedExempt("sed -n 's/hello/world/' f");
  assertAllowedExempt("sed 's/error/warning/g' f");
});

test("review 10: '-' et '&mot' ne sont pas des discards de redirection", () => {
  for (const c of ["echo hi > -", "echo hi >> -", "echo hi >& '&x'", "echo hi >& '&x' 2>&1"]) {
    assertBlocked(c);
  }
  for (const c of ["echo hi 2>&1", "echo hi 2>&-", "echo hi > /dev/null", "curl http://example.com -o -"]) {
    assertAllowedExempt(c);
  }
});

test("review 11: $((…)) arithmétique n'est pas une redirection", () => {
  for (const c of ["echo $((1 > 0))", 'echo "$((1 > 0))"', "(( x > 5 ))"]) {
    assert.equal(analyzeBashCommand(c).mutating, false, `pas mutant : ${c}`);
  }
  // Les substitutions de commande DANS l'arithmétique restent analysées.
  assert.equal(analyzeBashCommand("echo $(( $(rm -rf /tmp/x) + 1 ))").mutating, true);
});

test("review 12: les valeurs d'options ne sont pas des chemins", () => {
  for (const c of [
    "truncate -s 0 .compagnon/x",
    "touch -d tomorrow .compagnon/x",
    "mkdir -m 700 .compagnon/x",
    "chmod -R 755 .compagnon/f",
  ]) {
    assertAllowedExempt(c);
  }
  for (const c of ["touch -d tomorrow", "mkdir -m 700"]) {
    assert.equal(analyzeBashCommand(c).mutating, false, `commande sans opérande : ${c}`);
  }
  assertBlocked("truncate -s 0 /tmp/x");
  assertBlocked("mkdir -m 700 /tmp/x");
});

test("review 13: pkgDir n'est plus une zone exempte", () => {
  const inPkg = path.join(PKG_DIR, "gate-self-write.txt");
  const state = armedGate();
  const result = decide(state, "write", { path: inPkg }, { cwd: CWD, pkgDir: PKG_DIR, now: NOW });
  assert.equal(result.block, true, "le plugin ne peut pas modifier son propre paquet");
  assert.equal(state.budget, 0);
  const ok = decide(
    armedGate(),
    "write",
    { path: path.join(CWD, ".compagnon", "notes.md") },
    { cwd: CWD, pkgDir: PKG_DIR, now: NOW },
  );
  assert.equal(ok.block, false, ".compagnon reste exempté");
});

test("review 14: sort -o extrait sa cible (zone exempte, hors zone refusé)", () => {
  assertAllowedExempt("sort -o .compagnon/x file");
  assertAllowedExempt("sort -o /dev/null file");
  assertBlocked("sort -o /tmp/x file");
  assertBlocked("sort --output=/tmp/x file");
  assertBlocked("sort -o/tmp/x file");
  assertBlocked("sort -o - file"); // crée un fichier `./-`
  assert.equal(analyzeBashCommand("sort file").mutating, false);
});
