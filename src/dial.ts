/**
 * Autonomy dial (levels 0–5) and the level 3+ shape-check — a pure module.
 *
 * Owns what the dial MEANS (doc/05-DIAL-ET-GATE.md: the level table) and the
 * one mechanical consequence doc/05 attaches to it: at level ≥ 3 the parts
 * reserved to the learner are the function BODIES, so a write that drops a
 * big block of statements inside a body is refused even when the gate would
 * allow it: neither an approval, nor a `/compagnon ship` window lifts the level
 * protection ("the approval does not override the level").
 *
 * Contract: doc/05-DIAL-ET-GATE.md (§Le dial, §Le gate mécanique),
 * doc/10-PHASES-ET-CRITERES.md §Phase 2, tasks/decisions.md (config.level).
 * Constraints (doc/09-ARCHITECTURE.md): pure — `node:*` built-ins only, no
 * pi/TypeBox import, no side effect, and no throw on the data path: this
 * module is consulted on every write, learning must never block a session by
 * accident (`shapeCheckAddedText` returns ok=true on any internal error).
 *
 * Design notes (deliberate, documented):
 * - Level data lives here rather than in a JSON asset: one file, no I/O, no
 *   read failure to handle (tasks/decisions.md, "niveaux embarqués").
 * - The shape-check is the SIMPLE, deliberately coarse detector doc/05 asks
 *   for — a statement budget inside bodies, not a language parser. It errs
 *   toward allow (only an explicit detection denies) because the write it
 *   judges may be a legitimate skeleton in a language the heuristic has never
 *   seen; the pedagogical cost of a miss is one extra conversation, the cost
 *   of a false deny is the learner unable to save their own work.
 * - The budget counts STATEMENTS, not lines: `function f(){a();b();c();d();}` is
 *   4 statements, not 1. Nesting is cumulative (a nested block raises the
 *   enclosing body's count instead of hiding in it), a statement run that opens
 *   no body at all is an insertion into an existing body (audit p2b B3/B4), and
 *   a `def f(): <corps>` one-liner is a filled body. This is still a heuristic,
 *   not a parser; its known blind spot (code hidden in a comment) is documented
 *   at the classifier.
 * - Polarity is the INVERSE of socratiskill's `shape-check.ts` (which denies
 *   anything that is not demonstrably a skeleton): here the AI writes by
 *   default and only the learner's reserved part (bodies) is protected.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ LEVEL TABLE (doc/05, verbatim semantics)                                 │
 * ├──────────────────────────────────────────────────────────────────────────┤
 * │ 0  off               learning disabled, no checkpoints (⇔ mode off)      │
 * │ 1  default           AI writes everything, human designs + validates     │
 * │ 2  gaps              AI writes everything with `À COMPLÉTER (à toi)`     │
 * │ 3  skeletons         AI writes skeletons/signatures/config, NOT bodies  │
 * │ 4  hints             AI writes hints + short examples (≤ 8 lines)       │
 * │ 5  nothing           AI writes no code (questions, review, hints)       │
 * └──────────────────────────────────────────────────────────────────────────┘
 */

// ===========================================================================
// 1. Niveaux
// ===========================================================================

export interface LevelSpec {
  n: 0 | 1 | 2 | 3 | 4 | 5;
  name: string;
  /** Ce que l'IA écrit à ce niveau (doc/05, colonne « L'IA écrit… »). */
  aiWrites: string;
  /** Ce que l'humain écrit. */
  humanWrites: string;
  /** Checkpoints actifs à ce niveau. */
  checkpoints: string;
}

/** Niveau par défaut de l'installation neuve (doc/05 : niveau 1). */
export const DEFAULT_LEVEL = 1;

/** Table des niveaux 0–5 (doc/05-DIAL-ET-GATE.md §Le dial). */
export const LEVELS: Record<number, LevelSpec> = {
  0: {
    n: 0,
    name: "off",
    aiWrites: "Rien — apprentissage désactivé (équivalent de `mode off`).",
    humanWrites: "—",
    checkpoints: "Aucun",
  },
  1: {
    n: 1,
    name: "ai-writes-validated",
    aiWrites: "Tout ; l'humain conçoit et valide chaque étape.",
    humanWrites: "Rien (l'humain conçoit et valide).",
    checkpoints: "Build, Design et Implementation complets",
  },
  2: {
    n: 2,
    name: "ai-writes-with-gaps",
    aiWrites: "Tout, avec quelques trous marqués `À COMPLÉTER (à toi)`.",
    humanWrites: "Les petits trous désignés.",
    checkpoints: "Complets (Build, Design, Implementation)",
  },
  3: {
    n: 3,
    name: "skeletons",
    aiWrites: "Squelettes, signatures, config ; jamais les corps.",
    humanWrites: "Les corps de fonctions.",
    checkpoints: "Design + review du squelette",
  },
  4: {
    n: 4,
    name: "hints-and-examples",
    aiWrites: "Hints et exemples courts (≤ 8 lignes) + review.",
    humanWrites: "Presque tout.",
    checkpoints: "Design + review pas à pas",
  },
  5: {
    n: 5,
    name: "human-writes-all",
    aiWrites: "Rien (questions, review, hints).",
    humanWrites: "Tout.",
    checkpoints: "Design + drills (`/compagnon review`)",
  },
};

/** Vrai pour un entier 0–5 (les autres valeurs viennent d'un config corrompu). */
export function isValidLevel(n: number): boolean {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 5;
}

/**
 * Spec du niveau `n`, borné à 0–5. Une valeur non finie (NaN, Infinity,
 * `undefined` déguisé) retombe sur le niveau par défaut : le dial ne doit
 * jamais rendre une session inutilisable à cause d'un config abîmé.
 */
export function levelSpec(n: number): LevelSpec {
  if (typeof n !== "number" || !Number.isFinite(n)) return LEVELS[DEFAULT_LEVEL];
  const clamped = Math.min(5, Math.max(0, Math.trunc(n)));
  return LEVELS[clamped];
}

/**
 * Cohérence niveau 0 ⇔ `mode off` (doc/05 : « Niveau 0 ⇔ mode off »).
 * Vrai si les deux réglages racontent la même chose : niveau 0 avec mode off,
 * ou niveau > 0 avec un mode qui enseigne. Un niveau hors barème n'affirme
 * rien → false (l'appelant garde la paire telle quelle).
 */
export function levelZeroIsModeOff(level: number, mode: string): boolean {


  if (!isValidLevel(level)) return false;
  if (typeof mode !== "string") return false;
  const off = mode.trim().toLowerCase() === "off";
  return level === 0 ? off : !off;
}
/**
 * RÉPARE la paire {level, mode} après qu'un des deux réglages a changé
 * (audit externe n°3, finding 3 : la règle vivait en double dans les
 * handlers /compagnon level et /compagnon mode — source de dérive).
 * L'invariant est celui de `levelZeroIsModeOff` : niveau 0 ⇔ mode off.
 * `winner` = le réglage que l'utilisateur vient de poser ; l'autre suit :
 * - "level" : level 0 → mode "off" ; level > 0 sur mode off → "sidecar" ;
 * - "mode"  : mode "off" → level 0 ; mode enseignant sur level 0 → level 1.
 * Pure : mute l'objet reçu, ne touche à rien d'autre (ni pause/resume).
 */
export function syncLevelMode(cfg: { level: number; mode: string }, winner: "level" | "mode"): void {
  if (winner === "level") {
    if (cfg.level === 0) cfg.mode = "off";
    else if (cfg.mode === "off") cfg.mode = "sidecar";
  } else {
    if (cfg.mode === "off") cfg.level = 0;
    else if (cfg.level === 0) cfg.level = 1;
  }
}


// ===========================================================================
// 2. Shape-check (niveaux ≥ 3)
// ===========================================================================

/** Lignes de statement consécutives tolérées dans un corps avant deny. */
export const SHAPE_MAX_STATEMENTS = 3;
/** Lignes ajoutées tolérées pour un fichier markup/config (aucune notion de corps). */
export const SHAPE_MAX_FILE_LINES = 40;

export interface ShapeCheckResult {
  ok: boolean;
  reason?: string;
  suspiciousBlocks: number;
}

/**
 * Extensions jugées par le nombre de lignes seulement (doc/05 : le niveau 3
 * autorise la « config »). Un fichier de données n'a pas de corps à laisser
 * vide : lui appliquer un budget de statements refuserait tout squelette
 * honnête. Tout le reste est traité comme du CODE (le côté strict).
 */
const MARKUP_EXTENSIONS: ReadonlySet<string> = new Set([
  ".json", ".yaml", ".toml", ".md", ".txt", ".html", ".css", ".env", ".csv",
  ".xml", ".ini", ".svg",
]);

/** `.ts`, `ts`, `app.TS` → `.ts` (nom de fichier accepté aussi, par tolérance). */
function normalizeExtension(fileExtension: string): string {
  if (typeof fileExtension !== "string") return "";
  const base = fileExtension.trim().toLowerCase().split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return base === "" ? "" : `.${base}`;
  return base.slice(dot);
}

/** Ligne qui ouvre un bloc indenté (Python & co : pas d'accolades). */
const PY_BLOCK_OPEN =
  /^(?:async\s+)?(?:def|class|if|elif|else|for|while|try|except|finally|with|match|case|do)\b[^;]*:\s*$/;

/** Mot-clé qui introduit une exécution : jamais une simple signature. */
const STATEMENT_KEYWORD =
  /^(?:return|if|elif|else|for|foreach|while|switch|case|break|continue|throw|raise|yield|await|defer|del|delete|new|print|println|echo|assert|with|try|catch|finally|do|guard|panic|exit|emit|puts|require|typeof|instanceof|select|insert|update|merge|exec(?:ute)?|call|upsert|truncate)\b/i;

/** Marqueurs explicitement autorisés à tenir lieu de corps (contrat doc/05). */
const MARKERS =
  /À COMPLÉTER|A COMPLETER|\bTODO\b|\bFIXME\b|not implemented|unimplemented|NotImplemented(?:Error|Exception)|\bpass\b|(?:^|[^.\w])\.\.\.(?:[^.\w]|$)/i;

/** Commentaire de ligne (toutes familles). `;` isolé = terminaison structurelle. */
function isCommentLine(trimmed: string): boolean {
  return (
    trimmed.startsWith("//") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("<!--") ||
    trimmed.startsWith("-->") ||
    trimmed.startsWith("--") ||
    trimmed === ";"
  );
}

/**
 * Retire chaînes et commentaires de fin de ligne pour que les accolades d'un
 * `"{"` littéral ou d'un `# TODO {` ne faussent pas la profondeur de bloc.
 * Volontairement non exhaustif : une approximation ne peut qu'ajouter une
 * accolade fantôme, donc au pire un deny sur un fichier déjà suspect.
 */
function stripStringsAndComments(line: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { quote = c; continue; }
    if (c === "/" && line[i + 1] === "/") break;
    if (c === "#") break;
    if (c === "-" && line[i + 1] === "-") break;
    out += c;
  }
  return out;
}


/** La ligne est-elle purement structurelle (`{`, `}`, `);`, `end`…) ? */
function isStructural(code: string): boolean {
  const t = code.trim();
  if (t === "") return true;
  if (/^[{}()[\];,<>]+$/.test(t)) return true;
  if (/^(?:end|begin|fi|esac|done)\b[\s\w]*;?$/i.test(t)) return true;
  return false;
}

/** Signature/declaration : une ligne qui n'écrit pas de logique. */
function isSignature(code: string): boolean {
  const t = code.trim().replace(/[;{]\s*$/, "").trim();
  if (t === "") return true;
  if (STATEMENT_KEYWORD.test(t)) return false;
  // imports, décorateurs, pragmas
  if (/^(?:import|from|export\s+(?:\*|\{)|require\s*\(|use|using|#include|#import|package|@[\w.]+)/.test(t)) return true;
  // declarations nommées (multi-langages)
  if (
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b/.test(t) ||
    /^(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum|namespace|module|struct|trait|impl|protocol|record|actor|delegate)\b/.test(t) ||
    /^(?:async\s+)?def\s+\w+/.test(t) ||
    /^(?:pub(?:\([^)]*\))?\s+)?(?:fn|fun|func|sub|proc)\s+\w+/.test(t)
  ) return true;
  // `const f = (a) => {` / `const f = async () =>`
  if (/^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?\([^)]*\)\s*(?::[^=]+)?=>/.test(t)) return true;
  // membre de données / annotation de type : `id: string;`, `total?: number`
  if (/^[\w$]+\??\s*:\s*[^=;(){},[\]]+[,;]?$/.test(t)) return true;
  // entrée de dictionnaire à clé citée : `"host": "localhost",`
  if (/^["'][^"']+["']\s*:\s*[^=;(){},[\]]+[,;]?$/.test(t)) return true;
  // la même entrée après retrait des chaînes laisse `: ,` ou `: 8080,`
  // (clé citée + valeur littérale) : ce n'est pas un statement.
  if (/^:\s*[^=;(){},[\]]*[,;]?$/.test(t)) return true;
  // membre d'interface / signature typée : `login(e: string): void`
  if (/^[\w$<>[\],\s.?*&|:]+\s+[\w$]+\s*\([^()]*\)\s*(?::\s*[\w$<>[\],\s.|?]+)?$/.test(t)) return true;
  // méthode avec modificateurs : `public run(a: T): void`
  if (/^(?:public|private|protected|internal|static|readonly|abstract|override|async|final|virtual)\s+.+\([^()]*\)/.test(t)) return true;
  return false;
}

/**
 * Une `def` dont le corps tient sur la ligne de signature (`def f(): return 1`).
 * Miroir Python de l'ancien `hasInlineBody` : la déclaration porte un corps, donc
 * la ligne n'est plus une simple signature — un corps inline est un corps rempli
 * (seul un marqueur `pass` / `...` / `raise NotImplementedError` le blanchit).
 */
const PY_INLINE_BODY =
  /^(?:async\s+)?def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*(?:->[^:]+)?:\s*(\S.*)$/;

/** `BEGIN` … `END` d'une procédure stockée : ouvre / referme un corps SQL. */
const SQL_FRAME_OPEN = /^begin\b/i;
const SQL_FRAME_CLOSE = /^end\b/i;

/** Un template literal porte-t-il du code ? (détection volontairement simple) */
function templateCarriesCode(inner: string): boolean {
  const hasStatement = inner.includes(";");
  const hasBlock = inner.includes("{") || /\b(?:function|return)\b/.test(inner);
  return hasStatement && hasBlock;
}

/**
 * Réécrit les template literals AVANT le découpage en lignes.
 * - template qui porte du CODE (`;` + `{`/`function`/`return`) : les backticks
 *   deviennent des accolades, le contenu est donc analysé comme un corps — sinon
 *   `const p = `…code…`; eval(p);` passerait pour deux statements inertes
 *   (audit p2b B3-4).
 * - template purement textuel : remplacé par une chaîne vide (jeton inerte) pour
 *   que ses lignes ne soient pas relues comme du code.
 * Heuristique assumée : un template sans `;` ni accolade reste du texte.
 */
function rewriteTemplates(text: string): string {
  return text.replace(/`([\s\S]*?)`/g, (_whole, inner: string) =>
    templateCarriesCode(inner) ? `{${inner}}` : "''",
  );
}

/** Un fragment qui n'écrit aucune logique : ponctuation, signature, marqueur. */
function isInertSegment(segment: string): boolean {
  const t = segment.trim();
  if (t === "") return true;
  if (MARKERS.test(t)) return true;
  return isStructural(t) || isSignature(t);
}

type ShapeToken = "statement" | "open" | "close";

/**
 * Profondeur des groupes `( )` / `[ ]` ouverts sur la ligne. Une signature ou un
 * appel étalé sur plusieurs lignes (`def f(\n  a,\n):`) reste structurel : ses
 * lignes de continuation ne sont pas des statements (sinon deux signatures
 * honnêtes dépasseraient le budget).
 */
function groupDelta(code: string): number {
  let depth = 0;
  for (const char of code) {
    if (char === "(" || char === "[") depth++;
    else if (char === ")" || char === "]") depth--;
  }
  return depth;
}
/**
 * Découpe une ligne (déjà purgée de ses chaînes et commentaires) en unités de
 * sens : un statement se termine par `;`, `{` ou `}`. Compter par unité et non
 * par ligne est ce qui ferme le one-liner dense : `function f(){a();b();c();d();}`
 * vaut 4 statements, pas 1 (audit p2b B3-1). Un fragment inerte ne compte pas ;
 * un fragment final qui laisse un groupe `(`/`[` ouvert n'est pas terminé, donc
 * pas compté (appel ou signature étalés sur plusieurs lignes).
 */
function scanShapeTokens(code: string, trailingIsComplete: boolean): ShapeToken[] {
  const tokens: ShapeToken[] = [];
  let buffer = "";
  const flush = (): void => {
    if (!isInertSegment(buffer)) tokens.push("statement");
    buffer = "";
  };
  for (const char of code) {
    if (char === ";") flush();
    else if (char === "{") {
      flush();
      tokens.push("open");
    } else if (char === "}") {
      flush();
      tokens.push("close");
    } else buffer += char;
  }
  if (trailingIsComplete) flush();
  return tokens;
}

type LineKind = "blank" | "comment" | "marker" | "structural" | "signature" | "statement";

/** Classe une ligne AJOUTÉE : tout ce qui n'est pas explicitement inoffensif est un statement. */
function classifyAddedLine(code: string): LineKind {
  const t = code.trim();
  if (t === "") return "blank";
  if (isCommentLine(t)) return "comment";
  if (MARKERS.test(t)) return "marker";
  if (isStructural(t)) return "structural";
  if (isSignature(t)) return "signature";
  return "statement";
}

function hintLadder(kind: "body" | "file", detail: string): string {
  const lead =
    kind === "body"
      ? "Level 3+: function bodies are yours to write — I provide skeletons, signatures and hints (ask for the hint ladder L0–L4)."
      : "Level 3+: content this large is yours to write — I provide skeletons, config outlines and hints (ask for the hint ladder L0–L4).";
  return `${lead} ${detail}`;
}

/**
 * Le contenu ajouté a-t-il la forme d'un squelette (niveaux ≥ 3) ?
 *
 * Deux régimes, doc/05 :
 * - markup/config (.json, .yaml, .md, …) : nombre de lignes ajoutées >
 *   SHAPE_MAX_FILE_LINES → deny. Pas de notion de corps.
 * - code : budget de SHAPE_MAX_STATEMENTS statements par corps (entre une
 *   signature/`{` et sa fermeture, accolades ou indentation Python). Les unités
 *   sont comptées par statement (`;`, `{`…`}`, SQL `BEGIN`…`END`) et non par
 *   ligne, un corps imbriqué AUGMENTE le compteur du corps englobant au lieu de
 *   le réinitialiser, et un texte qui n'ouvre aucun corps (insertion via
 *   replace/edit) est jugé sur ses statements isolés (audit p2b B3/B4). Les
 *   marqueurs autorisés (`À COMPLÉTER`, TODO, FIXME, `pass`, `...`,
 *   `throw new Error("not implemented")`), commentaires, lignes vides,
 *   accolades et signatures ne consomment pas le budget.
 *
 * ok=false UNIQUEMENT sur détection explicite ; toute erreur interne →
 * ok=true (fail-open : le gate ne doit jamais bloquer la session par accident).
 * Le `reason` (anglais, ≤ 2 phrases) cite le niveau et l'échelle d'aide
 * L0–L4 ; c'est le seul texte que l'IA et l'humain verront.
 */
export function shapeCheckAddedText(addedText: string, fileExtension: string): ShapeCheckResult {
  try {
    const text = typeof addedText === "string" ? addedText : "";
    const ext = normalizeExtension(fileExtension);

    if (MARKUP_EXTENSIONS.has(ext)) {
      const lines = text.split(/\r\n|\r|\n/);
      let counted = 0;
      for (const line of lines) if (line.trim() !== "") counted++;
      if (counted <= SHAPE_MAX_FILE_LINES) return { ok: true, suspiciousBlocks: 0 };
      return {
        ok: false,
        suspiciousBlocks: 1,
        reason: hintLadder(
          "file",
          `Detected ${counted} added lines in a ${ext || "plain"} file (limit ${SHAPE_MAX_FILE_LINES}).`,
        ),
      };
    }

    const lines = rewriteTemplates(text).split(/\r\n|\r|\n/);
    // Body frames: one statement budget per body, opened by a block brace, an
    // indented `:` block (Python & co) or a SQL `BEGIN`. A statement is counted
    // in EVERY open frame, so a nested block raises the enclosing body's count
    // instead of hiding in it. Markers, comments, blanks, signatures and
    // punctuation consume nothing.
    type FrameKind = "brace" | "py" | "sql";
    interface Frame {
      kind: FrameKind;
      statements: number;
    }
    const frames: Frame[] = [];
    let framesOpened = 0; // un texte qui n'ouvre aucun corps ne peut être qu'une insertion (B4)
    let braceDepth = 0;
    let groupDepth = 0; // `(` / `[` ouverts à la fin de la ligne précédente
    const pyBlocks: number[] = []; // indents des blocs indentés ouverts
    let inBlockComment = false;
    let worst = 0; // plus gros corps rencontré (pour le message)
    let blocks = 0; // corps fautifs (un corps n'est compté qu'une fois)
    let ambientStatements = 0; // statements hors de tout corps (insertion, B4)
    let inlineBody = false; // `def f(): return …` — un corps rempli sur une ligne

    const pushFrame = (kind: FrameKind): void => {
      frames.push({ kind, statements: 0 });
      framesOpened++;
    };
    const popFrame = (kind: FrameKind): void => {
      const top = frames[frames.length - 1];
      if (top === undefined || top.kind !== kind) return; // structure mixte : on s'arrête là
      frames.pop();
    };
    const countStatement = (allowAmbient: boolean): void => {
      if (frames.length === 0) {
        // Une ligne de continuation (signature/appel multi-lignes) n'est pas un
        // statement isolé : elle ne doit pas nourrir la règle « sans corps » (B4).
        if (allowAmbient) ambientStatements++;
        return;
      }
      for (const frame of frames) {
        frame.statements++;
        if (frame.statements > worst) worst = frame.statements;
        if (frame.statements === SHAPE_MAX_STATEMENTS + 1) blocks++;
      }
    };

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (inBlockComment) {
        if (trimmed.includes("*/") || trimmed.includes("-->")) inBlockComment = false;
        continue;
      }
      if (trimmed === "") continue;
      if (
        (trimmed.startsWith("/*") && !trimmed.includes("*/")) ||
        (trimmed.startsWith("<!--") && !trimmed.includes("-->"))
      ) {
        inBlockComment = true;
        continue;
      }

      const indent = rawLine.length - rawLine.trimStart().length;
      // Un décalage vers la gauche referme les blocs indentés qu'il dépasse.
      while (pyBlocks.length > 0 && indent <= (pyBlocks[pyBlocks.length - 1] as number)) {
        pyBlocks.pop();
        popFrame("py");
      }

      const code = stripStringsAndComments(trimmed);
      const continuing = groupDepth > 0; // la ligne commence dans un groupe `(` / `[`
      groupDepth = Math.max(0, groupDepth + groupDelta(code));
      const kind = classifyAddedLine(code);
      // Commentaires et marqueurs (TODO, `pass`, `...`) ne consomment rien.
      // Blind spot ASSUMÉ (audit p2b B3-6) : du code caché dans un commentaire
      // (`// if(a){b();…}`) n'est pas compté. Le dé-commenter demande `sed`, que
      // le wiring d'index.ts bloque déjà à level ≥ 3 (bash-éditeur), et refuser
      // un commentaire interdirait les squelettes documentés (doc/05).
      if (kind === "blank" || kind === "comment" || kind === "marker") continue;

      // `def f(): <corps>` : le corps tient sur la ligne de signature. Un
      // marqueur (`pass`, `...`, `raise NotImplementedError`) reste un squelette ;
      // toute autre expression est un corps rempli, donc refusée (B3-2).
      const inline = PY_INLINE_BODY.exec(code);
      if (inline !== null) {
        const body = (inline[1] ?? "").trim();
        if (body !== "" && !MARKERS.test(body)) inlineBody = true;
        continue;
      }

      // SQL stocké : `BEGIN` ouvre un corps, `END` le referme (B3-3).
      if (SQL_FRAME_OPEN.test(code)) pushFrame("sql");
      else if (SQL_FRAME_CLOSE.test(code)) popFrame("sql");

      for (const token of scanShapeTokens(code, groupDepth === 0)) {
        if (token === "statement") countStatement(!continuing);
        else if (token === "open") {
          braceDepth++;
          pushFrame("brace");
        } else if (braceDepth > 0) {
          braceDepth--;
          popFrame("brace");
        }
      }

      if (PY_BLOCK_OPEN.test(code)) {
        pyBlocks.push(indent);
        pushFrame("py");
      }
    }

    if (inlineBody) {
      return {
        ok: false,
        suspiciousBlocks: 1,
        reason: hintLadder(
          "body",
          "Detected an inline body on the signature line (`def f(): …`): that body is filled, not a skeleton.",
        ),
      };
    }
    if (blocks > 0) {
      return {
        ok: false,
        suspiciousBlocks: blocks,
        reason: hintLadder(
          "body",
          `Detected ${worst} statements inside a single body (limit ${SHAPE_MAX_STATEMENTS}).`,
        ),
      };
    }
    // B4 : le texte ajouté n'ouvre aucun corps, il s'insère donc dans un corps
    // existant (replace/edit). Un squelette honnête n'aligne pas 4+ statements
    // isolés — au-delà du budget, c'est un corps déguisé.
    if (framesOpened === 0 && ambientStatements > SHAPE_MAX_STATEMENTS) {
      return {
        ok: false,
        suspiciousBlocks: 1,
        reason: hintLadder(
          "body",
          `Added statements without a frame: ${ambientStatements} statements and no body opened (limit ${SHAPE_MAX_STATEMENTS}).`,
        ),
      };
    }
    return { ok: true, suspiciousBlocks: 0 };
  } catch {
    return { ok: true, suspiciousBlocks: 0 }; // fail-open : jamais de deny sur erreur interne
  }
}
