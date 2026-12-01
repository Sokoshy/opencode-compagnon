/**
 * pi-compagnon — extensions/gate.ts
 * ===================================
 * Gate mécanique à polarité « approbation » (doc/05-DIAL-ET-GATE.md §« Le gate
 * mécanique ») : quand le gate est ON et qu'aucune approbation d'implémentation
 * n'est active, tout tool d'écriture/mutation est bloqué (`{ block: true, reason }`
 * sur l'event `tool_call`, AVANT exécution).
 *
 * Invariants (security-critical, audités par un audit adversarial indépendant) :
 * - AUCUNE écriture disque du state du gate : l'approbation vit en mémoire
 *   uniquement et est perdue au restart (« restarting is not approval »).
 * - Fail-open GLOBAL sur erreur interne : une exception du gate ne doit jamais
 *   bloquer ni crasher la session ; un deny n'est émis que sur décision explicite.
 * - Fail-open pour les tools inconnus (deny uniquement sur décision explicite et
 *   sûre) ; `bash`/`powershell` sont toujours analysés.
 * - Zéro dialog / zéro UI dans le chemin de décision : même comportement en
 *   TUI/print/json/rpc (doc/08).
 * - Le reason du deny ne fuit pas de secrets : on tronque à ~200 chars et on ne
 *   sort jamais de output de commande brut.
 *
 * Deux couches dans UN fichier :
 *   1. cœur PUR (imports `node:*` uniquement, testable `node --test`) ;
 *   2. glue pi (`import type` uniquement pour l'API pi → aucun import runtime du
 *      package pi, ce qui garde le fichier chargeable en node pur ; la fonction
 *      runtime `isToolCallEventType` est résolue par import dynamique paresseux
 *      avec un fallback local identique).
 *
 * Choix documentés :
 * - `decide()` mute le state (décrément du budget + nettoyage du ship expiré) :
 *   c'est le choix « décrémentation dans decide » autorisé par la spec.
 * - `undo_last_change` est traité comme un tool d'écriture (c'est une mutation de
 *   fichiers) même si la liste de la spec ne le nomme pas explicitement.
 * - Exemption bash : un bash mutant n'est exempté que si TOUTES les cibles
 *   d'écriture détectées (redirections, args fichiers de `tee`, destination de
 *   `cp`/`mv`/`ln`/`install`/`rsync`) sont exemptes ET qu'un mutant a une cible
 *   issue de la COMMANDE ; une redirection seule n'est blanchie que pour un
 *   lecteur sûr (`echo`, `printf`, `cat`…) — best effort, faux positifs
 *   assumés (prix du verrou, doc/05).
 * - `codemode` passe toujours (spec) : le gate n'est PAS une frontière absolue
 *   contre le harnais lui-même (doc/05 §« Ce que le gate n'est pas »).
 * - `.sensible-vibes` (legacy) n'est PAS exempté : la spec ne liste que
 *   `.compagnon/**` (exemption élargie = zone de confiance élargie = refusé).
 * - Carve-out : `.gitignore` (à la racine d'une zone) et `.git/**` ne sont JAMAIS
 *   exemptés, même dans le package lui-même (spec explicite).
 * - `source`/`.` exécutent un script arbitraire → mutants (aucune cible : un
 *   script exempté ne blanchit pas son exécution).
 *
 * - Hard link (audit p1d B1–B3) : un fichier de zone avec `nlink > 1` (statSync) est
 *   NON exempté, et `ln` sans `-s` exige source ET cible dans une zone sûre.
 * - Préfixe GNU « g » normalisé (gsed→sed, gtar→tar, gcp→cp…) quand le nom sans « g »
 *   est une commande connue ; wrappers `timeout`/`busybox`/`doas`/`flock`/`chrt`/
 *   `setsid` déroulés (valeurs positionnelles consommées ; `env -S`/`--split-string`
 *   et `flock -c` analysés comme des commandes ; `exec -a` consommé).
 * - `$'…'` (ANSI-C) décodé (\xNN, \NNN octal, \\) dans le tokenizer ; `$"…"` = quote.
 * - `ssh`/`scp`/`mosh` et apt/dnf/yum/pacman/uv/poetry/pipx → mutants (conservateur,
 *   FP assumés) ; tar/unzip/7z/cpio, compresseurs (-d), compilateurs (-o), commande
 *   inconnue avec `-o`/`--output` → mutants.
 * - `pkgDir` n'est JAMAIS exempté (le plugin ne doit pas auto-modifier son propre
 *   gate) ; `decide()` ne throw jamais (try/catch interne → fail-open) et borne
 *   budget/shipUntil (D10).
 * - Signaux de process (`kill`…) hors scope : le gate couvre les mutations de
 *   fichiers/état disque.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │ AUTO-AUDIT ADVERSARIAL (gate ON, aucune approbation, cwd=/repo,           │
 * │ pkgDir=/pkg — réponse attendue de decide())                              │
 * ├──────────────────────────────────────────────────────────────────────────┤
 * │  1. write /repo/.compagnon/notes.md            → ALLOW (chemin exempt)   │
 * │  2. write ./../outside.md (cwd=/repo/sub)      → DENY  (resolve tue les  │
 * │     `..`, /repo/outside.md hors zone)                                    │
 * │  3. write /repo/.compagnon/../../etc/passwd    → DENY  (/etc/passwd)     │
 * │  4. .compagnon = symlink → /etc ; write dans   → DENY  (lstat symlink    │
 * │     .compagnon/x    partout sur la chaîne zone→cible = non exempté)     │
 * │  5. bash `echo hi > .compagnon/n.md`           → ALLOW (cible redirect   │
 * │     exemptée, sans consommer de budget)                                  │
 * │  6. bash `echo hi > /etc/x`                    → DENY                    │
 * │  7. bash `bash -c "rm -rf /tmp/x"`             → DENY  (récursion -c)    │
 * │  8. bash `ls | xargs rm`                       → DENY ; `ls | grep x`    │
 * │     → ALLOW (grep n'est pas un interpréteur de pipeline)                │
 * │  9. bash `find . -name '*.log' -delete`        → DENY                    │
 * │ 10. bash `cat <<'EOF' > f` …                   → DENY  (redirect > f)   │
 * │     bash `cat <<'EOF'\nrm -rf /\nEOF`           → ALLOW (corps heredoc   │
 * │     sauté : jamais parsé comme commande)                                 │
 * │ 11. bash `echo "a>b"` ; `echo x \> f`          → ALLOW (quote/échappement│
 * │     : `>` littéral, aucune écriture)                                     │
 * │ 12. bash `git -C /repo commit -m x`            → DENY ; `git status`     │
 * │     → ALLOW ; `git add x` → DENY (hors allowlist read-only git)           │
 * │ 13. bash `npm install`                         → DENY ; `npm test`       │
 * │     → ALLOW                                                              │
 * │ 14. bash `node -e "require('fs').writeFileSync(…)"` → DENY ;             │
 * │     `node --test` → ALLOW                                                │
 * │ 15. bash `sudo tee /etc/x`                     → DENY  (sudo déballé)   │
 * │     `curl -o /dev/null url` → ALLOW ; `wget url` → DENY (télécharge)    │
 * │ 16. bash `echo $(rm -rf x)` / `echo \`rm x\``  → DENY  ($()/backticks    │
 * │     récursés)                                                            │
 * │ 17. tool inconnu `foo` / `read` / `codemode`   → ALLOW (fail-open)       │
 * │ 18. powershell (sans chemin)                   → DENY  (tool écriture)   │
 * │ 19. budget : approveStep() → 10 mutations OK, la 11e → DENY             │
 * │ 20. ship(5,"urgent") → mutations ALLOW sans budget, puis re-DENY après  │
 * │     expiration (re-armement auto)                                        │
 * │ 21. bash `mv a .compagnon/b`                   → ALLOW (dest exemptée,   │
 * │     best effort) ; `cp .compagnon/a /etc/x`    → DENY (dest non exempt)  │
 * │ 22. write ~/.compagnon/opencode/config.json  → ALLOW ; write dans      │
 * │     pkgDir → DENY (jamais exempté) ; write <pkgDir>/.gitignore → DENY  │
 * │ 23. entrée malformée (path non-string, command non-string, state cassé) │
 * │     → jamais de throw : fail-open (allow) ou deny explicite             │
 * │ 24. bash `timeout 5 rm -rf /tmp/x` / `busybox rm x` / `doas rm x` /      │
 * │      `setsid rm x` → DENY (wrappers A1–A6)                               │
 * │ 25. bash `flock /tmp/l rm x` / `chrt -f 99 rm x` → DENY ; `gsed -i s/a/b/│
 * │      /etc/x` → DENY (préfixe g, A7)                                      │
 * │ 26. bash `env -S 'rm -rf /tmp/x'` / `env --split-string '…'` / `exec -a n│
 * │      rm x` → DENY (A8–A10)                                               │
 * │ 27. bash `sh -c $'rm -rf /tmp/x'` / `bash -c $'\x72\x6d -rf /tmp/x'` →   │
 * │      DENY ($'…' décodé, A11/A12)                                         │
 * │ 28. bash `awk 'BEGIN{system("rm")}'` / `awk '{print > "/tmp/e"}'` /      │
 * │      `xargs awk …` → DENY (A13–A15)                                      │
 * │ 29. bash `ruby -i.bak -pe …` / `perl -i -p …` / `deno eval '…'` /        │
 * │      `sqlite3 db '.output /tmp/e'` → DENY (A16–A19)                      │
 * │ 30. bash `tar -xzf a.tgz -C /etc` / `tar cf /tmp/x.tar /etc` / `unzip    │
 * │      a.zip -d /etc` / `7z x a.7z -o/etc` → DENY (A20/A21)                │
 * │ 31. bash `gzip -d f.gz` / `cpio -o > f` / `ssh localhost 'rm x'` → DENY  │
 * │      (A22/A23)                                                           │
 * │ 32. bash `apt install -y x` / `uv pip install --system x` / `poetry add  │
 * │      x` / `gcc -o /tmp/e .compagnon/e.c` → DENY (A24/A25)                │
 * │ 33. bash `install -d /tmp/e .compagnon/ok` / `install -D s /tmp/c        │
 * │      .compagnon/ok` → DENY (A26/A27)                                     │
 * │ 34. bash `ln /etc/passwd .compagnon/h` → DENY (source ln hors zone) ;    │
 * │      write .compagnon/h (nlink=2) → DENY (B1–B3)                         │
 * │ 35. decide(ctx=null) pkgDir vide → aucune zone package → DENY (D9) ;     │
 * │     pkgDir non vide → TOUJOURS DENY (plus de zone package) ;           │
 * │      state Proxy hostile → jamais de throw (E3)                          │
 * │ 36. budget=Infinity/NaN → 0 → DENY ; ship > 24 h → clampé 24 h ;         │
 * │      shipUntil non fini → null (D10)                                     │
 * └──────────────────────────────────────────────────────────────────────────┘
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { compagnonDir } from "./config.ts";

// ===========================================================================
// 1. CŒUR PUR
// ===========================================================================

/** Budget de mutations par approbation « Implement this step » (doc/05). */
export const MUTATION_BUDGET = 10;

export interface GateState {
  enabled: boolean;
  /** > 0 ⇔ approbation active ; chaque mutation non exemptée décrémente. */
  budget: number;
  /** epoch ms jusqu'auquel le gate est désarmé (`ship`) ; null = pas de ship. */
  shipUntil: number | null;
  shipReason?: string;
}

export type GateDecision = { block: true; reason: string } | { block: false };

export function createGateState(enabled: boolean): GateState {
  return { enabled, budget: 0, shipUntil: null };
}

/** Tools d'écriture/mutation connus → deny sans approbation (sauf exemption de chemin). */
export const WRITE_TOOLS: ReadonlySet<string> = new Set([
  "write",
  "edit",
  "replace",
  "replace_match",
  "insert",
  "copy",
  "move",
  "undo_last_change", // mutation de fichiers (choix documenté, cf. header)
  "powershell",
]);

/** Applique une approbation d'implémentation : budget = MUTATION_BUDGET. */
export function approveStep(state: GateState): void {
  state.budget = MUTATION_BUDGET;
}

/** Plafond du ship : 24 h (borne D10). */
export const MAX_SHIP_MINUTES = 24 * 60;
const MAX_SHIP_MS = MAX_SHIP_MINUTES * 60_000;

/** Désarme le gate `minutes` (défaut 10 si 0/absent ; clampé ≤ 24 h) à partir de `now` (epoch ms). */
export function ship(state: GateState, minutes: number, reason: string, now: number): void {
  const n = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const m = typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, MAX_SHIP_MINUTES) : 10;
  state.shipUntil = n + m * 60_000;
  state.shipReason = typeof reason === "string" ? reason : "";
}

export function setEnabled(state: GateState, enabled: boolean): void {
  state.enabled = enabled === true;
}

// ---------------------------------------------------------------------------
// Exemption de chemins
// ---------------------------------------------------------------------------

function isWithin(child: string, dir: string): boolean {
  const rel = path.relative(dir, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

function lstatIsSymlink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch (e) {
    // ENOENT → le composant n'existe pas encore (fichier cible d'une création) : pas un symlink.
    // Toute autre erreur → conservateur : on traite comme symlink (non exempté).
    return (e as { code?: string }).code !== "ENOENT";
  }
}

/** Vrai si un composant de la chaîne zone→abs (inclus) est un symlink. On ne suit JAMAIS les symlinks. */
function symlinkBetween(zone: string, abs: string): boolean {
  if (lstatIsSymlink(zone)) return true;
  const rel = path.relative(zone, abs);
  if (rel === "") return false;
  let cur = zone;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    if (lstatIsSymlink(cur)) return true;
  }
  return false;
}

/** Racine git de cwd (dossier ou FICHIER `.git` — worktree) ou null. */
function gitRootOf(cwd: string): string | null {
  let dir = path.resolve(cwd);
  for (;;) {
    try {
      if (fs.existsSync(path.join(dir, ".git"))) return dir;
    } catch {
      return null;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Dossiers candidats à la discovery (cwd, puis parents jusqu'à la racine git incluse ; cwd seul sans git). */
function candidateRoots(cwd: string): string[] {
  const start = path.resolve(cwd);
  const root = gitRootOf(start);
  if (!root) return [start];
  const out: string[] = [];
  let dir = start;
  for (;;) {
    out.push(dir);
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

/**
 * Exemption de chemin (toujours, même sans approbation) :
 * `.compagnon/**` (sous cwd ou un parent jusqu'à la racine git) et `~/.compagnon/opencode/**`.
 * Résout le chemin (path.resolve tue les `..`), étend `~`, refuse le contournement
 * par symlink (lstat sur toute la chaîne zone→cible), par hard link (statSync :
 * nlink > 1 → inode partagé hors zone), et carve-out `.gitignore`/`.git` (jamais
 * exemptés, même dans le package). `pkgDir` n'est jamais exempté (le gate ne doit
 * pas pouvoir modifier son propre code) ; le paramètre reste pour l'API.
 */
export function isPathExempt(p: string, cwd: string, pkgDir: string): boolean {
  try {
    if (typeof p !== "string" || p.trim() === "") return false;
    let abs = p;
    if (abs === "~" || abs.startsWith("~/")) abs = path.join(os.homedir(), abs.slice(1));
    abs = path.resolve(cwd, abs); // absolu + normalisé ; `..` neutralisé ici
    const zones: string[] = candidateRoots(cwd).map((d) => path.join(d, ".compagnon"));
    zones.push(compagnonDir());
    void pkgDir; // jamais une zone d'exemption
    for (const zone of zones) {
      if (!isWithin(abs, zone)) continue;
      const rel = path.relative(zone, abs);
      // carve-out : .gitignore à la racine de la zone et .git/** jamais exemptés
      if (rel === ".gitignore" || rel === ".git" || rel.startsWith(".git" + path.sep)) continue;
      if (symlinkBetween(zone, abs)) continue; // symlink (même interne à la zone) → non exempté
      // hard link (audit p1d B1–B3) : nlink > 1 = inode partagé avec un chemin hors zone
      // (un répertoire a toujours nlink ≥ 2 → check seulement sur les non-dossiers)
      try {
        const st = fs.statSync(abs);
        if (!st.isDirectory() && st.nlink > 1) continue;
      } catch (e) {
        if ((e as { code?: string }).code !== "ENOENT") continue; // stat en erreur → conservateur
      }
      return true;
    }
    return false;
  } catch {
    return false; // entrée malformée → non exemptée (fail vers deny explicite, jamais de throw)
  }
}

// ---------------------------------------------------------------------------
// Analyse bash (AVANT exécution)
// ---------------------------------------------------------------------------

export interface BashAnalysis {
  mutating: boolean;
  /** cibles d'écriture détectées (redirections, tee, dest cp/mv/…) — best effort */
  targets: string[];
  detail: string;
  /**
   * Audit externe n°3 (F1) : pour CHAQUE segment mutant, SES propres cibles.
   * L'exemption de chemins doit être prouvée segment par segment — un redirect
   * exempt ne peut pas blanchir un `rm` d'un autre segment, ni un mot mutant.
   */
  mutatingSegments: string[][];
  /** Provenance de chaque entrée de `mutatingSegments` (index parallèles). */
  mutatingSegmentInfo: SegmentInfo[];
  /** interne : marque du segment en cours (remise à zéro à chaque flush) */
  segmentMutating: boolean;
  /** interne : le segment en cours est mutant à cause de la COMMANDE (pas du redirect) */
  segmentFromCommand: boolean;
  /** interne : nombre de cibles fournies par la commande (pas par une redirection) */
  segmentCmdTargets: number;
  /** interne : mot de commande du segment en cours (basename normalisé) */
  segmentCmdName: string;
}

/** Provenance d'un segment mutant : une redirection exempte ne blanchit pas un mot mutant. */
export interface SegmentInfo {
  /** mutation due à la commande elle-même (rm, make, python -c, fonction…) */
  fromCommand: boolean;
  /** cibles issues de la commande (destinations, opérandes…) */
  cmdTargets: number;
  /** commande du segment ("" pour un segment de redirection seule) */
  cmd: string;
}

const SIMPLE_MUTATING: ReadonlySet<string> = new Set([
  "rm", "rmdir", "mv", "cp", "mkdir", "mkfifo", "mknod", "touch", "chmod", "chown",
  "chgrp", "setfacl", "ln", "truncate", "shred", "dd", "tee", "install", "rsync",
  "make", "gmake", "ninja", "eval", "npx",
]);

/** Commandes dont les args non-flag sont des CHEMINS opérés (audit n°3 F1). */
const FILE_ARG_CMDS: ReadonlySet<string> = new Set([
  "rm", "rmdir", "mkdir", "mkfifo", "mknod", "touch", "truncate", "shred",
]);

/** chmod et amis : premier opérande = mode/owner, le reste = chemins (F1). */
const MODE_ARG_CMDS: ReadonlySet<string> = new Set(["chmod", "chown", "chgrp", "setfacl"]);

/** Options qui prennent une valeur : cette valeur n'est PAS un chemin opéré. */
const FILE_ARG_OPTS_WITH_VALUE: Readonly<Record<string, ReadonlySet<string>>> = {
  truncate: new Set(["-s", "--size", "-r", "--reference"]),
  touch: new Set(["-d", "--date", "-r", "--reference", "-t"]),
  mkdir: new Set(["-m", "--mode"]),
  mkfifo: new Set(["-m", "--mode"]),
  mknod: new Set(["-m", "--mode"]),
  shred: new Set(["-n", "--iterations", "-s", "--size", "--random-source"]),
};

const PREFIX_WRAPPERS: ReadonlySet<string> = new Set([
  "sudo", "command", "exec", "env", "nice", "nohup", "stdbuf", "time", "ionice",
  "timeout", "busybox", "doas", "flock", "chrt", "setsid",
]);

const OPTS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-u", "-g", "-p", "-h", "-s", "-k", "-c", "-C", "-D", "-I", "-d", "-n", "-E", "-L", "-P",
  "-a", "--split-string",
  "--signal", "--kill-after", "--user", "--group", "--prompt", "--host",
]);

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish"]);

const PIPE_INTERPRETERS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "ksh", "fish", "python", "python3", "pypy", "pypy3",
  "node", "bun", "deno", "perl", "ruby", "php", "lua", "osascript",
]);

const PYTHON_CMDS: ReadonlySet<string> = new Set(["python", "python3", "pypy", "pypy3"]);

/**
 * Commands that merely READ stdin and can safely receive a heredoc body
 * (audit release C1): anything else fed by a heredoc is treated as executing
 * the body — the body is never scanned, so the segment is marked mutating.
 * `awk` is deliberately absent: `awk -f -` executes its stdin.
 */
const SAFE_HEREDOC_READERS: ReadonlySet<string> = new Set([
  "cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "jq", "wc", "sort", "uniq",
  "cut", "tr", "nl", "column", "sed", "less", "more", "md5sum", "sha1sum", "sha256sum",
  "sha512sum", "cksum", "base64", "xxd", "od", "strings", "file", "iconv", "fmt",
  "fold", "expand", "unexpand", "comm", "join", "paste", "diff",
]);

/**
 * Lecteurs/écrivains stdout sûrs : seuls eux peuvent blanchir une redirection
 * vers une cible exempte quand rien d'autre que la redirection n'est mutant.
 * (`sed -i/-f/w` est marqué avant d'arriver ici.)
 */
const SAFE_REDIRECT_CMDS: ReadonlySet<string> = new Set([
  ...SAFE_HEREDOC_READERS,
  "echo", "printf", "ls", "pwd", "date", "true", "false", ":", "test", "[",
  "diff", "cmp", "stat", "du", "df", "basename", "dirname", "realpath", "readlink",
]);

const NPM_LIKE: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn"]); // bun traité à part (-e)
const NPM_MUTATING: ReadonlySet<string> = new Set([
  "install", "i", "add", "remove", "rm", "un", "uninstall", "unlink", "update", "up",
  "upgrade", "dedupe", "rebuild", "ci", "publish", "unpublish", "link", "pack", "init",
  "create", "version", "audit", "exec",
]);

/** Sous-commandes bun connues : tout autre opérande est un script exécuté. */
const BUN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  ...NPM_MUTATING, "test", "run", "x", "repl", "pm", "build", "outdated", "patch",
  "upgrade", "info", "why", "help", "uninstall",
]);

const GIT_GLOBAL_OPTS_WITH_VALUE: ReadonlySet<string> = new Set([
  "-C", "--git-dir", "--work-tree", "--namespace", "--exec-path",
]);

const GIT_READONLY: ReadonlySet<string> = new Set([
  "status", "diff", "diff-tree", "diff-files", "log", "show", "rev-parse", "ls-files",
  "ls-tree", "cat-file", "blame", "describe", "shortlog", "name-rev", "count-objects",
  "fsck", "verify", "grep", "reflog", "merge-base", "ls-remote",
  // conditionnels (flags) : branch, tag, stash, remote, config, worktree
  "branch", "tag", "stash", "remote", "config", "worktree",
]);

/** Déballeurs : créent/extraient des fichiers sur disque → mutants (audit p1d A20–A22). */
const ARCHIVE_TOOLS: ReadonlySet<string> = new Set([
  "tar", "unzip", "7z", "7za", "7zr", "cpio", "ar", "dpkg-deb", "rpm2cpio",
]);
/** Compresseurs : mutants sauf sortie stdout / listage / test purs. */
const COMPRESSORS: ReadonlySet<string> = new Set([
  "gzip", "gunzip", "bzip2", "bunzip2", "xz", "unxz", "lzma", "unlzma",
  "zstd", "unzstd", "lz4", "lzop",
]);
/** Compilateurs/assembleurs : écrivent toujours un fichier de sortie (A24). */
const COMPILERS: ReadonlySet<string> = new Set([
  "gcc", "g++", "cc", "c++", "clang", "clang++", "tcc", "zig", "rustc", "nasm", "ld", "as",
]);
/** Gestionnaires de paquets mutants (read-only = FP assumé, A25). */
const PKG_MANAGERS: ReadonlySet<string> = new Set([
  "apt", "apt-get", "dnf", "yum", "pacman", "uv", "poetry", "pipx",
]);
/** Exécution distante : conservateur → mutant (la cible est hors zone, A23). */
const REMOTE_EXEC: ReadonlySet<string> = new Set(["ssh", "scp", "sftp", "mosh"]);
/** Toutes les commandes reconnues → normalise le préfixe GNU « g » (gsed→sed, gtar→tar). */
const KNOWN_CMDS: ReadonlySet<string> = new Set([
  ...SIMPLE_MUTATING, ...PREFIX_WRAPPERS, ...SHELLS, ...PIPE_INTERPRETERS, ...NPM_LIKE,
  ...PYTHON_CMDS, ...ARCHIVE_TOOLS, ...COMPRESSORS, ...COMPILERS, ...PKG_MANAGERS, ...REMOTE_EXEC,
  "git", "sed", "find", "xargs", "pip", "pip3", "cargo", "curl", "wget", "node", "deno",
  "bun", "perl", "ruby", "php", "lua", "awk", "gawk", "mawk", "sqlite3", "go",
]);
const FIND_MUTATING_PREFIXES = ["-exec", "-ok", "-delete", "-fprint", "-fprintf", "-fls"];

function firstNonOption(args: string[]): string | undefined {
  for (const a of args) if (!a.startsWith("-")) return a;
  return undefined;
}

/** Opérandes non-option (les valeurs des options à valeur sont sautées). */
function nonOptionOperands(args: string[], withValue?: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      for (let k = i + 1; k < args.length; k++) out.push(args[k]);
      break;
    }
    if (a.length > 1 && a.startsWith("-") && a !== "-") {
      if (withValue?.has(a)) i++; // la valeur n'est pas un opérande
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Option courte `flag` dans un cluster (`-ec`, `-c'code'`) : renvoie le reste
 * attaché après la lettre et l'argument suivant. `--` coupe l'analyse.
 */
function findShortOpt(args: string[], flag: string): { attached: string; next: string } | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return null;
    if (a.length < 2 || a[0] !== "-" || a[1] === "-") continue;
    const pos = a.indexOf(flag, 1);
    if (pos < 0) continue;
    return { attached: a.slice(pos + 1), next: args[i + 1] ?? "" };
  }
  return null;
}

/** `-t DIR` / `--target-directory[=]DIR` : destination séparée des opérandes. */
function splitTargetDirs(args: string[]): { dirs: string[]; operands: string[] } {
  const dirs: string[] = [];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      for (let k = i + 1; k < args.length; k++) operands.push(args[k]);
      break;
    }
    if (a === "-t" || a === "--target-directory") {
      if (i + 1 < args.length) dirs.push(args[++i]);
      continue;
    }
    if (a.startsWith("--target-directory=")) {
      dirs.push(a.slice("--target-directory=".length));
      continue;
    }
    if (a.startsWith("-t") && a.length > 2 && !a.startsWith("--")) {
      dirs.push(a.slice(2));
      continue;
    }
    if (a.length > 1 && a.startsWith("-") && a !== "-") continue;
    operands.push(a);
  }
  return { dirs, operands };
}

/** Cibles device qui n'écrivent aucun fichier (pas "-" : `sort -o -` crée `./-`). */
function isDeviceDiscard(t: string): boolean {
  return t === "/dev/null" || t === "/dev/tty" || t === "/dev/stdout" ||
    t === "/dev/fd/1" || t === "/dev/fd/2";
}

/** Sortie qui n'écrit aucun fichier (options `-o`/`-O` des fetchers : `-` = stdout). */
function isDiscardOutput(t: string): boolean {
  return t === "-" || isDeviceDiscard(t);
}

/**
 * Cible de redirection qui n'écrit aucun fichier, selon l'opérateur :
 * `>&N` duplique un fd et `>&-` le ferme, mais `>-` crée un fichier `-` et
 * `>&'&x'` crée un fichier `&x`.
 */
function isRedirectDiscard(op: string, t: string): boolean {
  if (t === "/dev/null" || t === "/dev/tty" || t === "/dev/stdout" ||
      t === "/dev/fd/1" || t === "/dev/fd/2") return true;
  return (op === ">&" || op === ">>&") && (t === "-" || /^\d+$/.test(t));
}

function truncate(s: string, max: number): string {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max) + "…" : one;
}

/** Marque le segment mutant ; `fromCommand` = la mutation vient de la commande, pas d'un redirect. */
function mark(scan: BashAnalysis, detail: string, fromCommand = true): void {
  scan.mutating = true;
  scan.segmentMutating = true;
  if (fromCommand) scan.segmentFromCommand = true;
  if (!scan.detail) scan.detail = detail;
}

/** Cible fournie par la commande elle-même (et non par une redirection). */
function pushCmdTarget(scan: BashAnalysis, t: string): void {
  scan.targets.push(t);
  scan.segmentCmdTargets += 1;
}

// --- scanner bas niveau -----------------------------------------------------

function findBacktick(cmd: string, from: number): number {
  let i = from;
  while (i < cmd.length) {
    if (cmd[i] === "\\") { i += 2; continue; }
    if (cmd[i] === "`") return i;
    i++;
  }
  return -1;
}

/** Fin de la parenthèse ouvrante à `open`, en ignorant quotes/échappements/backticks. -1 si rien. */
function findMatchingParen(cmd: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < cmd.length) {
    const c = cmd[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'") { const e = cmd.indexOf("'", i + 1); i = e < 0 ? cmd.length : e + 1; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < cmd.length) {
        if (cmd[j] === "\\") { j += 2; continue; }
        if (cmd[j] === '"') { j++; break; }
        j++;
      }
      i = j; continue;
    }
    if (c === "`") { const e = findBacktick(cmd, i + 1); i = e < 0 ? cmd.length : e + 1; continue; }
    if (c === "(") depth++;
    else if (c === ")") { depth--; if (depth === 0) return i; }
    i++;
  }
  return -1;
}

/**
 * Scanne uniquement les substitutions de commande d'un texte (ex. contenu
 * arithmétique `$((…))` ou `((…))`, où `>`/`<` ne sont pas des redirections).
 */
function scanSubstitutions(s: string, scan: BashAnalysis, depth: number): void {
  let i = 0;
  while (i < s.length) {
    if (s[i] === "\\") { i += 2; continue; }
    if (s[i] === "`") {
      const e = findBacktick(s, i + 1);
      if (e < 0) return;
      scanCommand(s.slice(i + 1, e), scan, depth + 1);
      i = e + 1; continue;
    }
    if (s[i] === "$" && s[i + 1] === "(" && s[i + 2] === "(") {
      const e = findMatchingParen(s, i + 1);
      if (e < 0) return;
      scanSubstitutions(s.slice(i + 3, e - 1), scan, depth + 1);
      i = e + 1; continue;
    }
    if (s[i] === "$" && s[i + 1] === "(") {
      const e = findMatchingParen(s, i + 1);
      if (e < 0) return;
      scanCommand(s.slice(i + 2, e), scan, depth + 1);
      i = e + 1; continue;
    }
    i++;
  }
}

/**
 * Lit un « mot » bash à partir de i (quotes, échappements, $(), `$((…))`,
 * backticks gérés ; les substitutions sont analysées récursivement via
 * scanCommand). `$` dans le texte signale un mot non résolu. Retourne le texte
 * déquoté et l'index de fin.
 */
function readToken(cmd: string, i: number, scan: BashAnalysis, depth: number): { text: string; end: number } {
  let w = "";
  let k = i;
  while (k < cmd.length) {
    const c = cmd[k];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === ";" || c === "&" || c === "|" ||
        c === "(" || c === ")" || c === "<" || c === ">") break;
    if (c === "\\") { if (k + 1 < cmd.length) { w += cmd[k + 1]; k += 2; } else k++; continue; }
    if (c === "'") {
      const e = cmd.indexOf("'", k + 1);
      if (e < 0) { w += cmd.slice(k + 1); k = cmd.length; } else { w += cmd.slice(k + 1, e); k = e + 1; }
      continue;
    }
    if (c === '"') {
      let j = k + 1;
      while (j < cmd.length) {
        const d = cmd[j];
        if (d === "\\" && j + 1 < cmd.length && '$"`\\'.includes(cmd[j + 1])) { w += cmd[j + 1]; j += 2; continue; }
        if (d === '"') { j++; break; }
        if (d === "`" ) {
          const e = findBacktick(cmd, j + 1);
          if (e < 0) { w += cmd.slice(j + 1); j = cmd.length; }
          else { scanCommand(cmd.slice(j + 1, e), scan, depth + 1); w += "$"; j = e + 1; }
          continue;
        }
        if (d === "$" && cmd[j + 1] === "(" && cmd[j + 2] === "(") {
          const e = findMatchingParen(cmd, j + 1);
          if (e < 0) { w += cmd.slice(j); j = cmd.length; }
          else { scanSubstitutions(cmd.slice(j + 3, e - 1), scan, depth + 1); w += "x"; j = e + 1; }
          continue;
        }
        if (d === "$" && cmd[j + 1] === "(") {
          const e = findMatchingParen(cmd, j + 1);
          if (e < 0) { w += cmd.slice(j); j = cmd.length; }
          else { scanCommand(cmd.slice(j + 2, e), scan, depth + 1); w += "$"; j = e + 1; }
          continue;
        }
        w += d; j++;
      }
      k = j; continue;
    }
    if (c === "$" && cmd[k + 1] === "'") {
      // ANSI-C $'…' (audit p1d A11/A12) : on décode \xNN, \NNN (octal), \\, \' — le
      // contenu décodé fait partie du mot (ex. payload de -c → analysé récursivement).
      let j = k + 2;
      while (j < cmd.length) {
        const d = cmd[j];
        if (d === "'") { j++; break; }
        if (d === "\\" && j + 1 < cmd.length) {
          const e = cmd[j + 1];
          if (e === "x") {
            const m = /^[0-9a-fA-F]{1,2}/.exec(cmd.slice(j + 2));
            if (m) { w += String.fromCharCode(parseInt(m[0], 16)); j += 2 + m[0].length; } else { w += "x"; j += 2; }
            continue;
          }
          if (e >= "0" && e <= "7") {
            const m = /^[0-7]{1,3}/.exec(cmd.slice(j + 1));
            if (m) { w += String.fromCharCode(parseInt(m[0], 8) & 0xff); j += 1 + m[0].length; continue; }
          }
          w += e; j += 2; continue; // \\ → \, \' → ', autre → la lettre (conservateur)
        }
        w += d; j++;
      }
      k = j; continue;
    }
    if (c === "$" && cmd[k + 1] === '"') { k++; continue; } // $"…" = double quote
    if (c === "$" && cmd[k + 1] === "(" && cmd[k + 2] === "(") {
      const e = findMatchingParen(cmd, k + 1);
      if (e < 0) { w += cmd.slice(k); k = cmd.length; }
      else { scanSubstitutions(cmd.slice(k + 3, e - 1), scan, depth + 1); w += "x"; k = e + 1; }
      continue;
    }
    if (c === "$" && cmd[k + 1] === "(") {
      const e = findMatchingParen(cmd, k + 1);
      if (e < 0) { w += cmd.slice(k); k = cmd.length; }
      else { scanCommand(cmd.slice(k + 2, e), scan, depth + 1); w += "$"; k = e + 1; }
      continue;
    }
    if (c === "`") {
      const e = findBacktick(cmd, k + 1);
      if (e < 0) { w += cmd.slice(k + 1); k = cmd.length; }
      else { scanCommand(cmd.slice(k + 1, e), scan, depth + 1); w += "$"; k = e + 1; }
      continue;
    }
    w += c; k++;
  }
  return { text: w, end: k };
}

/** Saute un mot (cible de redirection/herestring), index de fin. */
function skipWord(cmd: string, i: number, scan: BashAnalysis): number {
  return readToken(cmd, i, scan, 0).end;
}

/**
 * Lit une redirection à partir de i (`>` ou `&>`). Une redirection d'écriture
 * rend la commande mutante (provenance « redirection ») et enregistre sa cible,
 * sauf fd-dup/fermeture (`>&N`, `>&-`), /dev/null et /dev/tty.
 */
function readRedirect(cmd: string, i: number, scan: BashAnalysis): number {
  let j = i;
  while (j < cmd.length && "<>&|".includes(cmd[j])) j++;
  const op = cmd.slice(i, j);
  while (j < cmd.length && (cmd[j] === " " || cmd[j] === "\t")) j++;
  const t = readToken(cmd, j, scan, 0);
  // `>& mot` ne duplique le fd que si `mot` est un NUMÉRO (ou `-` = fermeture) ;
  // sinon c'est une redirection de fichier (`>& /etc/x` ≡ `> /etc/x`).
  if (op.includes(">") && !isRedirectDiscard(op, t.text)) {
    mark(scan, `redirection ${op} ${truncate(t.text, 60)}`, false);
    scan.targets.push(t.text);
  }
  return t.end;
}

// --- analyse d'un segment (une commande simple) -----------------------------

const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

function analyzeSegment(words: string[], inPipeline: boolean, scan: BashAnalysis, depth: number): void {
  if (words.length === 0) return; // segment « redirection seule » déjà marqué
  const w = words.slice();
  // Déballe les wrappers (sudo/env/nice/…) et les assignments FOO=bar devant la commande.
  for (;;) {
    if (w.length === 0) return;
    const first = w[0];
    if (ENV_ASSIGN.test(first)) { w.shift(); continue; }
    const lw = first.toLowerCase();
    if (PREFIX_WRAPPERS.has(lw)) {
      w.shift();
      while (w.length > 0 && w[0].startsWith("-")) {
        const opt = w[0].toLowerCase();
        w.shift();
        // `time -p/-v` sont des flags SANS valeur (ne pas avaler la commande suivante)
        const takesValue = OPTS_WITH_VALUE.has(opt) && !(lw === "time" && (opt === "-p" || opt === "-v"));
        if (takesValue && w.length > 0) {
          const val = w.shift() as string;
          // env -S/--split-string : le contenu est une COMMANDE → analysé récursivement (A8/A9)
          if (lw === "env" && (opt === "-s" || opt === "--split-string")) scanCommand(val, scan, depth + 1);
          // flock -c/--command : commande exécutée sous le lock
          if (lw === "flock" && (opt === "-c" || opt === "--command")) scanCommand(val, scan, depth + 1);
        }
      }
      // valeurs positionnelles : timeout (durée), chrt (priorité), flock (fichier lock)
      if ((lw === "timeout" || lw === "chrt" || lw === "flock") && w.length > 0 && !w[0].startsWith("-")) w.shift();
      continue;
    }
    break;
  }
  if (w.length === 0) return;
  // /bin/rm → rm ; préfixe GNU « g » normalisé (gsed→sed, gtar→tar, gcp→cp) quand le nom
  // sans « g » est une commande connue (git/grep/gzip, eux, ne sont pas touchés).
  let cmd = path.posix.basename(w[0]).toLowerCase();
  if (cmd.length > 1 && cmd[0] === "g" && KNOWN_CMDS.has(cmd.slice(1))) cmd = cmd.slice(1);
  const args = w.slice(1);
  scan.segmentCmdName = cmd;

  // Audit release F2: unresolved variable indirection (`CMD=rm; $CMD -rf x`)
  // hides the command word. Fail closed: a command word containing an
  // expansion (variable ou substitution de commande) is treated as mutating.
  if (cmd.includes("$")) {
    mark(scan, `unresolved command word (F2)`);
    return;
  }

  // `source`/`.` exécutent un script arbitraire : aucune cible (un script
  // exempté ne doit pas blanchir son exécution).
  if (cmd === "source" || cmd === ".") {
    mark(scan, `${cmd} (exécute un script)`);
    return;
  }

  if (inPipeline && PIPE_INTERPRETERS.has(cmd)) {
    mark(scan, `piped into interpreter ${cmd}`);
    return;
  }
  if (SIMPLE_MUTATING.has(cmd)) {
    if (FILE_ARG_CMDS.has(cmd)) {
      // Les valeurs d'options (-s 0, -d tomorrow, -m 700…) ne sont pas des chemins.
      const operands = nonOptionOperands(args, FILE_ARG_OPTS_WITH_VALUE[cmd]);
      if (operands.length === 0) return; // rien à opérer : la commande échoue d'elle-même
      mark(scan, cmd);
      for (const a of operands) pushCmdTarget(scan, a);
      return;
    }
    if (MODE_ARG_CMDS.has(cmd)) {
      const operands = nonOptionOperands(args).slice(1); // 1er opérande = mode/owner
      if (operands.length === 0) return;
      mark(scan, cmd);
      for (const a of operands) pushCmdTarget(scan, a);
      return;
    }
    mark(scan, cmd);
    // best effort : cibles d'écriture pour l'exemption de chemins
    if (cmd === "tee") {
      for (const a of nonOptionOperands(args)) pushCmdTarget(scan, a);
    } else if (cmd === "ln") {
      // hard link : sans -s, la SOURCE compte aussi (ln hors-zone → zone = B1)
      const { dirs, operands } = splitTargetDirs(args);
      const sym = args.includes("--symbolic") ||
        args.some((a) => a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("s"));
      if (sym) {
        if (dirs.length > 0) for (const d of dirs) pushCmdTarget(scan, d);
        else if (operands.length > 0) pushCmdTarget(scan, operands[operands.length - 1]);
      } else {
        for (const a of operands) pushCmdTarget(scan, a);
        for (const d of dirs) pushCmdTarget(scan, d);
      }
    } else if (cmd === "cp" && (args.includes("--link") ||
        args.some((a) => a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("l")))) {
      const { dirs, operands } = splitTargetDirs(args);
      for (const a of operands) pushCmdTarget(scan, a); // cp -l = hard link
      for (const d of dirs) pushCmdTarget(scan, d);
    } else if (cmd === "install") {
      // multi-cibles (A26/A27) : avec -d tous les args sont créés ; sinon tous sauf la source
      const { dirs, operands } = splitTargetDirs(args);
      const isD = args.includes("-d") || args.includes("--directory") ||
        args.some((a) => a.startsWith("-") && !a.startsWith("--") && a.slice(1).includes("d"));
      if (dirs.length > 0) {
        for (const a of operands) pushCmdTarget(scan, a);
        for (const d of dirs) pushCmdTarget(scan, d);
      } else {
        for (const t of isD ? operands : operands.slice(1)) pushCmdTarget(scan, t);
      }
    } else if (cmd === "cp" || cmd === "mv" || cmd === "rsync") {
      // Audit n°3 F1 : les SOURCES comptent — `mv /tmp/x .compagnon/y` détruit
      // un chemin hors zone même si la destination est exempte.
      const { dirs, operands } = splitTargetDirs(args);
      if (dirs.length > 0) {
        for (const a of operands) pushCmdTarget(scan, a); // -t : tous des sources
        for (const d of dirs) pushCmdTarget(scan, d);
      } else {
        for (const src of operands.slice(0, -1)) pushCmdTarget(scan, src);
        if (operands.length > 0) pushCmdTarget(scan, operands[operands.length - 1]);
      }
    }
    return;
  }
  if (cmd === "git") { analyzeGit(args, scan); return; }
  if (cmd === "sed") {
    const scripts: string[] = [];
    const operands: string[] = [];
    let sawF = false;
    let sawI = false;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (a === "--") {
        for (let j = k + 1; j < args.length; j++) operands.push(args[j]);
        break;
      }
      if (a.startsWith("--")) {
        if (/^--in-place/.test(a)) sawI = true;
        else if (a === "--file") { sawF = true; k++; }
        else if (a.startsWith("--file=")) sawF = true;
        else if (a === "--expression") { if (args[k + 1] !== undefined) scripts.push(args[++k]); }
        else if (a.startsWith("--expression=")) scripts.push(a.slice("--expression=".length));
        continue;
      }
      if (a.length > 1 && a[0] === "-") {
        const rest = a.slice(1);
        for (let j = 0; j < rest.length; j++) {
          const ch = rest[j];
          if (ch === "i") { sawI = true; break; } // -i[SUFFIX] : le reste est un suffixe
          if (ch === "f") { // -fFILE / -f FILE : le script n'est pas analysable
            sawF = true;
            if (j === rest.length - 1 && args[k + 1] !== undefined) k++;
            break;
          }
          if (ch === "e") { // -eSCRIPT / -e SCRIPT
            const val = rest.slice(j + 1);
            if (val) scripts.push(val);
            else if (args[k + 1] !== undefined) scripts.push(args[++k]);
            break;
          }
        }
        continue;
      }
      operands.push(a);
    }
    if (sawI) mark(scan, "sed -i");
    if (sawF) mark(scan, "sed -f (script fichier/stdin)");
    const checked = scripts.length > 0 ? scripts : operands.slice(0, 1);
    // w/W/e must be a sed command/flag, not any letter inside a regex.
    if (checked.some((s) => /(?:^|[;{}\n/])[wWe](?=\s|$|\/)/.test(s))) {
      mark(scan, "sed w/W/e (écrit/exécute)");
    }
    return;
  }
  if (cmd === "find") {
    for (const a of args) if (FIND_MUTATING_PREFIXES.some((p) => a === p || a.startsWith(p))) { mark(scan, `find ${a}`); return; }
    return;
  }
  if (cmd === "xargs") {
    // `xargs rm` / `xargs /bin/sh -c …` : toute commande mutante/interpréteur en argument
    for (const a of args) {
      if (a.startsWith("-")) continue;
      let lw = path.posix.basename(a).toLowerCase();
      if (lw.length > 1 && lw[0] === "g" && KNOWN_CMDS.has(lw.slice(1))) lw = lw.slice(1);
      if (SIMPLE_MUTATING.has(lw) || PIPE_INTERPRETERS.has(lw) || SHELLS.has(lw) || lw.endsWith("awk")) { mark(scan, `xargs ${lw}`); return; }
    }
    return;
  }
  if (NPM_LIKE.has(cmd)) {
    const sub = (firstNonOption(args) ?? "").toLowerCase();
    if (sub === "config") {
      if (!args.slice(1).some((a) => a === "get" || a === "list")) mark(scan, "npm config set");
      return;
    }
    if (NPM_MUTATING.has(sub)) mark(scan, `${cmd} ${sub}`);
    return; // run/test/start/ls/view/… → read-only
  }
  if (cmd === "pip" || cmd === "pip3") {
    const sub = (firstNonOption(args) ?? "").toLowerCase();
    if (sub === "install" || sub === "uninstall") mark(scan, `pip ${sub}`);
    return;
  }
  if (cmd === "cargo") {
    const sub = (firstNonOption(args) ?? "").toLowerCase();
    if (sub === "install" || sub === "build" || sub === "add" || sub === "remove" || sub === "update") {
      mark(scan, `cargo ${sub}`);
    }
    return;
  }
  if (cmd === "curl" || cmd === "wget") { analyzeFetch(cmd, args, scan); return; }
  if (PYTHON_CMDS.has(cmd)) {
    if (findShortOpt(args, "c")) { mark(scan, `${cmd} -c`); return; }
    const mi = args.indexOf("-m");
    if (mi >= 0) {
      if (mi + 1 < args.length) {
        const mod = args[mi + 1].toLowerCase();
        if (mod === "pip" || mod.startsWith("pip.")) {
          const sub = (args[mi + 2] ?? "").toLowerCase();
          if (sub === "install" || sub === "uninstall") { mark(scan, `${cmd} -m pip ${sub}`); return; }
        }
        if (mod === "venv" || mod === "virtualenv") { mark(scan, `${cmd} -m ${mod}`); return; }
      }
      return; // -m module : programme inconnu, fail-open (comportement existant)
    }
    if (nonOptionOperands(args).length > 0) { mark(scan, `${cmd} script (exécution)`); return; }
    return; // --version, -V, stdin sans script…
  }
  if (cmd === "node" || cmd === "deno") {
    if (findShortOpt(args, "e") || findShortOpt(args, "p") ||
        args.includes("--eval") || args.includes("--print") ||
        args.some((a) => a.startsWith("--eval=") || a.startsWith("--print="))) {
      mark(scan, `${cmd} -e`);
      return;
    }
    if (cmd === "deno") {
      const sub = (firstNonOption(args) ?? "").toLowerCase();
      if (sub === "eval") { mark(scan, "deno eval"); return; }
      if (sub === "run") {
        if (nonOptionOperands(args).length > 1) { mark(scan, "deno run script"); return; } // `-` inclus
      }
      return; // deno test/fmt/… → fail-open
    }
    if (args.some((a) => a === "--test" || a === "--check" || a === "-c" ||
        a === "--version" || a === "-v" || a === "--help" || a === "-h")) return;
    if (nonOptionOperands(args).length > 0) { mark(scan, "node script (exécution)"); return; }
    return; // node --test / --version / stdin
  }
  if (cmd === "bun") {
    if (findShortOpt(args, "e") || args.includes("--eval") || args.some((a) => a.startsWith("--eval="))) {
      mark(scan, "bun -e");
      return;
    }
    const sub = (firstNonOption(args) ?? "").toLowerCase();
    if (NPM_MUTATING.has(sub)) { mark(scan, `bun ${sub}`); return; }
    if (sub !== "" && !BUN_SUBCOMMANDS.has(sub)) { mark(scan, "bun script (exécution)"); return; }
    return;
  }
  if (SHELLS.has(cmd)) {
    const c = findShortOpt(args, "c");
    if (c) {
      const injected = [c.attached, c.next].filter((s) => s.length > 0);
      if (injected.length === 0) mark(scan, `${cmd} -c (conservateur)`);
      for (const inner of injected) scanCommand(inner, scan, depth + 1);
      return;
    }
    if (findShortOpt(args, "n") || args.includes("--noexec")) return; // syntax check only
    if (nonOptionOperands(args).length > 0) { mark(scan, `${cmd} script (exécution)`); return; }
    return; // bash/zsh interactif ou sans script
  }
  // in-place (-i collé ou séparé, ex. -i.bak) : perl/ruby -i réécrivent les fichiers (A16/A17)
  const inPlace = (a: string): boolean => a.startsWith("-") && a.length > 1 && a.slice(1).split(".")[0].includes("i");
  if (cmd === "perl" && (findShortOpt(args, "e") || args.some(inPlace))) { mark(scan, "perl -e/-i"); return; }
  if (cmd === "ruby" && (findShortOpt(args, "e") || args.some(inPlace))) { mark(scan, "ruby -e/-i"); return; }
  if (cmd === "php" && findShortOpt(args, "r")) { mark(scan, "php -r"); return; }
  if (cmd === "lua" && findShortOpt(args, "e")) { mark(scan, "lua -e"); return; }
  if (cmd === "perl" || cmd === "ruby" || cmd === "php" || cmd === "lua") {
    if (nonOptionOperands(args).length > 0) mark(scan, `${cmd} script (exécution)`);
    return;
  }
  if (cmd === "awk" || cmd === "gawk" || cmd === "mawk") {
    // conservateur : system( ou redirection > (hors >=) dans le programme → mutant (A13/A14)
    const all = args.join(" ");
    if (/system\s*\(/.test(all) || all.replace(/>=/g, "").includes(">")) mark(scan, "awk system()/redirection >");
    return;
  }
  if (cmd === "sqlite3") {
    if (args.some((a) => a.startsWith(".output") || a.startsWith(".once") || a === ".shell")) mark(scan, "sqlite3 .output/.once");
    return;
  }
  if (ARCHIVE_TOOLS.has(cmd)) {
    mark(scan, `${cmd} (archive : crée/extrait des fichiers)`);
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if ((cmd === "tar" && (a === "-C" || a === "--directory")) ||
          (cmd === "unzip" && (a === "-d" || a === "--dir")) ||
          (cmd === "7z" && a === "-o")) {
        if (args[k + 1]) pushCmdTarget(scan, args[k + 1]);
      }
      if (cmd === "7z" && a.startsWith("-o") && a.length > 2 && !a.startsWith("--")) pushCmdTarget(scan, a.slice(2));
      if (cmd === "unzip" && a.startsWith("-d") && a.length > 2 && !a.startsWith("--")) pushCmdTarget(scan, a.slice(2));
    }
    return;
  }
  if (COMPRESSORS.has(cmd)) {
    // mutant sauf sortie stdout (-c/--stdout) ou listage/test purs (A22)
    const ro = args.some((a) => a === "-c" || a === "--stdout" || a === "--to-stdout" ||
      a === "-l" || a === "--list" || a === "-t" || a === "--test" || a === "--lint");
    if (!ro) mark(scan, `${cmd} (compresse/écrit un fichier)`);
    return;
  }
  if (COMPILERS.has(cmd)) {
    if (args.includes("--version") || args.includes("--help")) return;
    mark(scan, `${cmd} (compilateur : écrit un binaire)`);
    const oi = args.indexOf("-o");
    if (oi >= 0 && args[oi + 1]) pushCmdTarget(scan, args[oi + 1]);
    const oa = args.find((a) => a.startsWith("-o") && a.length > 2 && !a.startsWith("--"));
    if (oa) pushCmdTarget(scan, oa.slice(2));
    return;
  }
  if (cmd === "go") {
    const sub = (firstNonOption(args) ?? "").toLowerCase();
    if (["build", "install", "get", "generate", "clean", "fmt", "work", "mod"].includes(sub) ||
        args.some((a) => a === "-o" || (a.startsWith("-o") && a.length > 2 && !a.startsWith("--")))) {
      mark(scan, `go ${sub || "-o"}`);
      const oi = args.indexOf("-o");
      if (oi >= 0 && args[oi + 1]) pushCmdTarget(scan, args[oi + 1]);
    }
    return; // go test/run/vet → fail-open
  }
  if (PKG_MANAGERS.has(cmd)) { mark(scan, `${cmd} (gestionnaire de paquets)`); return; }
  if (REMOTE_EXEC.has(cmd)) { mark(scan, `${cmd} (exécution distante, hors zone)`); return; }
  // Commande inconnue → fail-open, MAIS -o/--output[= ] <chemin> écrit un fichier → mutant
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "-o" || a === "--output") {
      const t = args[k + 1];
      if (t !== undefined && t !== "" && !isDeviceDiscard(t)) {
        mark(scan, `inconnu -o ${truncate(t, 60)}`);
        pushCmdTarget(scan, t);
      }
    } else if (a.startsWith("--output=")) {
      const t = a.slice("--output=".length);
      if (t) { mark(scan, `inconnu --output=${truncate(t, 60)}`); pushCmdTarget(scan, t); }
    } else if (a.startsWith("-o") && a.length > 2 && !a.startsWith("--")) {
      const t = a.slice(2);
      mark(scan, `inconnu -o${truncate(t, 60)}`); pushCmdTarget(scan, t);
    }
  }
}

function analyzeGit(args: string[], scan: BashAnalysis): void {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    const raw = args[i];
    const a = raw.toLowerCase();
    // `-c name=value` / `--config-env=…` injecte une config (hooks, fsmonitor,
    // alias…) exécutée par git : mutant quel que soit le sous-commande.
    if (raw === "-c" || (raw.startsWith("-c") && !raw.startsWith("--")) ||
        a === "--config-env" || a.startsWith("--config-env=")) {
      mark(scan, "git -c/--config-env (config injectée)");
      return;
    }
    if (GIT_GLOBAL_OPTS_WITH_VALUE.has(a)) { i += 2; continue; }
    i++;
  }
  const sub = (args[i] ?? "").toLowerCase();
  if (!sub) return; // `git` seul → aide, read-only
  if (!GIT_READONLY.has(sub)) { mark(scan, `git ${sub}`); return; }
  const rest = args.slice(i + 1);
  const okFlags = (res: string[], res2: RegExp) => res.length === 0 || res.every((a) => res2.test(a));
  switch (sub) {
    case "branch":
      if (!okFlags(rest, /^--?(list|l|a|r|remotes|show-current|v|verbose)$/)) mark(scan, "git branch");
      return;
    case "tag":
      if (!okFlags(rest, /^--?(list|l|n)$/)) mark(scan, "git tag");
      return;
    case "stash":
      if (!(rest[0] === "list" || rest[0] === "show")) mark(scan, "git stash");
      return;
    case "remote":
      if (!(rest.length === 0 || rest.every((a) => a === "-v" || a === "show" || a === "--verbose"))) mark(scan, "git remote");
      return;
    case "config":
      if (!rest.some((a) => a === "--get" || a === "--get-all" || a === "--get-regexp" || a === "--list" || a === "-l")) {
        mark(scan, "git config");
      }
      return;
    case "worktree":
      if (rest[0] !== "list") mark(scan, "git worktree");
      return;
    default:
      return; // read-only
  }
}

function analyzeFetch(cmd: string, args: string[], scan: BashAnalysis): void {
  if (cmd === "wget") {
    // wget sauvegarde par défaut → mutant, sauf --spider ou sortie discard
    if (args.includes("--spider")) return;
    const oi = args.findIndex((a) => a === "-O" || a === "--output-document");
    if (oi >= 0 && isDiscardOutput(args[oi + 1] ?? "")) return;
    if (args.some((a) => a.startsWith("-O") && a.length > 2 && isDiscardOutput(a.slice(2)))) return;
    mark(scan, "wget (télécharge des fichiers)");
    return;
  }
  // curl : mutant seulement avec un flag de sortie écrivant un vrai fichier
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a === "-o" || a === "--output") {
      const t = args[k + 1] ?? "";
      if (t && !isDiscardOutput(t)) { mark(scan, `curl -o ${truncate(t, 60)}`); pushCmdTarget(scan, t); }
    } else if (a.startsWith("--output=")) {
      const t = a.slice("--output=".length);
      if (!isDiscardOutput(t)) { mark(scan, `curl --output=${truncate(t, 60)}`); pushCmdTarget(scan, t); }
    } else if (a.startsWith("-o") && a.length > 2 && !a.startsWith("--")) {
      const t = a.slice(2);
      if (!isDiscardOutput(t)) { mark(scan, `curl -o${truncate(t, 60)}`); pushCmdTarget(scan, t); }
    } else if (a === "-O" || a === "--remote-name" || a === "--remote-name-all") {
      mark(scan, `curl ${a} (sauvegarde un fichier)`);
    }
  }
}

// --- scanner de commandes (segments séparés par ; && || | newline) ----------

const MAX_SCAN_DEPTH = 8;

function scanCommand(cmd: string, scan: BashAnalysis, depth: number): void {
  if (depth > MAX_SCAN_DEPTH) {
    mark(scan, "nesting trop profond (conservateur)");
    return;
  }
  const n = cmd.length;
  let i = 0;
  let words: string[] = [];
  let word = "";
  let hasWord = false;
  let inPipeline = false;
  const pendingHeredocs: { delim: string; stripTabs: boolean }[] = [];

  const pushWord = () => { if (hasWord) { words.push(word); word = ""; hasWord = false; } };
  // Audit externe n°3 (F1) : frontière d'attribution — les cibles poussées
  // depuis le dernier flush appartiennent au segment qui se termine.
  let targetsMark = 0;
  const flushSegment = (afterPipe: boolean) => {
    pushWord();
    // Les marks peuvent venir du niveau CHAR (redirections lues pendant
    // l'accumulation) comme de analyzeSegment : on lit le flag APRÈS
    // l'analyse, on le remet à zéro pour le segment suivant.
    analyzeSegment(words, inPipeline, scan, depth);
    if (scan.segmentMutating) {
      scan.mutatingSegments.push(scan.targets.slice(targetsMark));
      scan.mutatingSegmentInfo.push({
        fromCommand: scan.segmentFromCommand,
        cmdTargets: scan.segmentCmdTargets,
        cmd: scan.segmentCmdName,
      });
    }
    targetsMark = scan.targets.length;
    scan.segmentMutating = false;
    scan.segmentFromCommand = false;
    scan.segmentCmdTargets = 0;
    scan.segmentCmdName = "";
    words = [];
    inPipeline = afterPipe;
  };

  while (i < n) {
    const c = cmd[i];
    if (c === " " || c === "\t" || c === "\r") { pushWord(); i++; continue; }
    if (c === "#" && !hasWord) { // commentaire : jusqu'à la fin de ligne
      const e = cmd.indexOf("\n", i);
      if (e < 0) break;
      i = e;
      continue;
    }
    if (c === "\n") {
      flushSegment(false);
      // Consomme les corps d'heredoc (jamais parsés comme des commandes).
      while (pendingHeredocs.length > 0 && i < n) {
        let j = i + 1;
        while (j < n && cmd[j] !== "\n") j++;
        const line = cmd.slice(i + 1, j);
        const hd = pendingHeredocs[0];
        const cmp = (hd.stripTabs ? line.replace(/^\t+/, "") : line).trimEnd();
        if (cmp === hd.delim) pendingHeredocs.shift();
        i = j;
        if (j >= n) { pendingHeredocs.length = 0; break; }
      }
      i++;
      continue;
    }
    if (c === ";") { flushSegment(false); i++; continue; }
    if (c === "&") {
      if (cmd[i + 1] === ">") { pushWord(); i = readRedirect(cmd, i, scan); continue; } // &> / &>>
      if (cmd[i + 1] === "&") { flushSegment(false); i += 2; continue; }
      flushSegment(false); i++; continue; // background
    }
    if (c === "|") {
      if (cmd[i + 1] === "|") { flushSegment(false); i += 2; continue; }
      flushSegment(true); i++; continue; // pipeline : le segment suivant est analysé
    }
    if (c === "(") {
      const end = findMatchingParen(cmd, i);
      if (end < 0) { mark(scan, "parenthèse mal formée (conservateur)"); return; }
      if (hasWord) {
        // `nom()` / `arr=(…)` : définition de fonction ou tableau, jamais
        // exécuté ici mais un appel ultérieur ne serait pas analysé → marqué.
        mark(scan, "définition de fonction/tableau (conservateur)");
      } else if (cmd[i + 1] === "(") {
        // `(( … ))` arithmétique : `>`/`<` n'y sont pas des redirections.
        scanSubstitutions(cmd.slice(i + 2, end - 1), scan, depth + 1);
      } else {
        scanCommand(cmd.slice(i + 1, end), scan, depth + 1);
      }
      i = end + 1;
      continue;
    }
    if (c === ")") { i++; continue; } // fermante orpheline (consumée par findMatchingParen sinon)
    if (c === ">") {
      if (cmd[i + 1] === "(") { // process substitution >(cmd)
        const end = findMatchingParen(cmd, i + 1);
        if (end < 0) { mark(scan, "process substitution mal formée (conservateur)"); return; }
        scanCommand(cmd.slice(i + 2, end), scan, depth + 1);
        i = end + 1;
        continue;
      }
      pushWord();
      i = readRedirect(cmd, i, scan);
      continue;
    }
    if (c === "<") {
      if (cmd[i + 1] === "<") {
        if (cmd[i + 2] === "<") { i = skipWord(cmd, i + 3, scan); continue; } // herestring <<< : entrée
        let k = i + 2;
        let stripTabs = false;
        if (cmd[k] === "-") { stripTabs = true; k++; }
        while (k < n && (cmd[k] === " " || cmd[k] === "\t")) k++;
        const t = readToken(cmd, k, scan, depth);
        if (t.text) {
          pendingHeredocs.push({ delim: t.text, stripTabs });
          // Audit release C1: a heredoc feeding a stdin-reading interpreter
          // (bash / sh -s / python3 - / node / perl / ruby…) executes its body,
          // which is never scanned. Deny conservatively unless the command is
          // a known safe stdin reader.
          const first = (words[0] ?? "").toLowerCase().split("/").pop() ?? "";
          if (!SAFE_HEREDOC_READERS.has(first)) mark(scan, `heredoc → ${first || "stdin"} (C1)`);
        }
        i = t.end;
        continue;
      }
      if (cmd[i + 1] === "(") { // process substitution <(cmd)
        const end = findMatchingParen(cmd, i + 1);
        if (end < 0) { mark(scan, "process substitution mal formée (conservateur)"); return; }
        scanCommand(cmd.slice(i + 2, end), scan, depth + 1);
        i = end + 1;
        continue;
      }
      i = skipWord(cmd, i + 1, scan); // redirection d'entrée : non mutante
      continue;
    }
    // mot (quotes/échappements/$()/backticks gérés par readToken)
    const t = readToken(cmd, i, scan, depth);
    word += t.text;
    hasWord = true;
    i = t.end;
  }
  flushSegment(false);
}

/** Analyse complète d'une commande bash (segments analysés un par un). */
export function analyzeBashCommand(command: string): BashAnalysis {
  const scan: BashAnalysis = {
    mutating: false,
    targets: [],
    detail: "",
    mutatingSegments: [],
    mutatingSegmentInfo: [],
    segmentMutating: false,
    segmentFromCommand: false,
    segmentCmdTargets: 0,
    segmentCmdName: "",
  };
  try {
    scanCommand(String(command ?? ""), scan, 0);
  } catch (e) {
    // Entrée malformée → conservateur : on considère mutant (deny explicite, pas de crash).
    scan.mutating = true;
    scan.detail = `analyse bash en échec (conservateur) : ${truncate(String(e), 80)}`;
  }
  return scan;
}

/** Détecte les commandes bash mutantes AVANT exécution. Faux positifs assumés (prix du verrou). */
export function isBashMutating(command: string): boolean {
  return analyzeBashCommand(command).mutating;
}

// ---------------------------------------------------------------------------
// Décision
// ---------------------------------------------------------------------------

function denyReason(toolName: string, detail: string): string {
  const detected = detail ? ` Detected: ${truncate(detail, 200)}.` : "";
  return (
    "Implementation checkpoint required before writing — describe the step and propose it " +
    '(`question` at `Implementation checkpoint`, exact answer `Implement this step`, `Present this step → Implement this step`, `MUTATION_BUDGET=10`), or use /compagnon ship <min> <reason> for an urgent fix, ' +
    `or /compagnon gate off. [compagnon gate] blocked ${toolName} (no active implementation approval / ` +
    `mutation budget exhausted).${detected}`
  );
}

function mutationGate(state: GateState, toolName: string, detail: string): GateDecision {
  if (state.budget > 0) {
    state.budget -= 1; // décrémentation dans decide (choix documenté)
    return { block: false };
  }
  return { block: true, reason: denyReason(toolName, detail) };
}

/**
 * Décision du gate. Mute le state (budget, ship expiré) — documenté.
 * - jamais de throw vers l'appelant (try/catch interne → fail-open, E3) ; budget et
 *   shipUntil corrompus bornés (D10 : budget clampé [0, MUTATION_BUDGET], ship ≤ 24 h,
 *   valeurs non finies → 0 / null).
 * - disabled / ship actif → allow (sans consommer de budget)
 * - tool d'écriture : chemin exempt → allow (sans budget) ; sinon budget/deny
 * - bash : non mutante → allow ; mutante → allow sans budget SEULEMENT si toutes
 *   les cibles d'écriture détectées sont exemptes ; sinon budget/deny
 * - tout le reste (read, grep, tools inconnus…) → allow (fail-open)
 */
export function decide(
  state: GateState,
  toolName: string,
  input: { path?: string; command?: string; [k: string]: unknown },
  ctx: { cwd: string; pkgDir: string; now: number },
): GateDecision {
  try {
    return decideInner(state, toolName, input, ctx);
  } catch {
    return { block: false }; // cœur no-throw (E3) : erreur interne → fail-open
  }
}

/**
 * Pure bash exemption check shared by `decide` and the permission glue.
 * A redirect-only exempt target never whitens a mutant command without a
 * command-owned target (`python3 -c … > .compagnon/log`), and an exempt
 * redirect alone is accepted only for safe readers.
 */
export function bashExemptWithoutBudget(
  command: string,
  ctx: { cwd: string; pkgDir: string },
): boolean {
  try {
    const a = analyzeBashCommand(command);
    if (!a.mutating) return true;
    return (
      a.mutatingSegments.length > 0 &&
      a.mutatingSegments.every((ts, idx) => {
        if (ts.length === 0 || !ts.every((t) => isPathExempt(t, ctx.cwd, ctx.pkgDir))) {
          return false;
        }
        const info = a.mutatingSegmentInfo[idx];
        if (!info) return false;
        if (!info.fromCommand) return info.cmd === "" || SAFE_REDIRECT_CMDS.has(info.cmd);
        return info.cmdTargets > 0;
      })
    );
  } catch {
    return false; // fail closed: an unreadable command is not exempt
  }
}

function decideInner(
  state: GateState,
  toolName: string,
  input: { path?: string; command?: string; [k: string]: unknown },
  ctx: { cwd: string; pkgDir: string; now: number },
): GateDecision {
  // Entrée malformée → fail-open (jamais de throw vers l'appelant).
  if (!state || typeof state !== "object") return { block: false };
  const inp = (input && typeof input === "object" ? input : {}) as {
    path?: string;
    command?: string;
    [k: string]: unknown;
  };
  if (!ctx || typeof ctx !== "object") {
    ctx = { cwd: process.cwd(), pkgDir: "", now: Date.now() };
  }
  const now = typeof ctx.now === "number" && Number.isFinite(ctx.now) ? ctx.now : Date.now();
  // bornes (D10) : état corrompu → valeurs sûres (fail-closed sur le budget)
  if (typeof state.budget !== "number" || !Number.isFinite(state.budget)) state.budget = 0;
  else state.budget = Math.min(Math.max(state.budget, 0), MUTATION_BUDGET);
  if (state.shipUntil !== null && state.shipUntil !== undefined) {
    if (typeof state.shipUntil !== "number" || !Number.isFinite(state.shipUntil)) {
      state.shipUntil = null;
      delete state.shipReason;
    } else {
      if (state.shipUntil > now + MAX_SHIP_MS) state.shipUntil = now + MAX_SHIP_MS; // ship ≤ 24 h
      if (now >= state.shipUntil) { state.shipUntil = null; delete state.shipReason; } // re-arm auto
    }
  }
  if (!state.enabled) return { block: false };
  if (state.shipUntil !== null && now < state.shipUntil) return { block: false };

  if (toolName === "bash") {
    const command = typeof inp.command === "string" ? inp.command : "";
    if (command.trim() === "") return { block: false };
    const a = analyzeBashCommand(command);
    if (!a.mutating) return { block: false };
    // Audit externe n°3 (F1) : CHAQUE segment mutant doit prouver SES cibles.
    // Une redirection exempte ne blanchit jamais un mutant sans cible
    // (`python3 -c … > .compagnon/log`) : il faut une cible issue de la
    // COMMANDE, ou une redirection seule émise par un lecteur sûr (echo, cat…).
    const exemptAll = a.mutatingSegments.length > 0 &&
      a.mutatingSegments.every((ts, idx) => {
        if (ts.length === 0 || !ts.every((t) => isPathExempt(t, ctx.cwd, ctx.pkgDir))) return false;
        const info = a.mutatingSegmentInfo[idx];
        if (!info) return false;
        if (!info.fromCommand) return info.cmd === "" || SAFE_REDIRECT_CMDS.has(info.cmd);
        return info.cmdTargets > 0;
      });
    if (exemptAll) return { block: false }; // toutes les cibles de tous les segments mutants sont exemptées
    const detail = `${a.detail ? a.detail + " — " : ""}${truncate(command, 200)}`;
    return mutationGate(state, toolName, detail);
  }

  if (WRITE_TOOLS.has(toolName)) {
    const p = typeof inp.path === "string" ? inp.path : undefined;
    if (p !== undefined && isPathExempt(p, ctx.cwd, ctx.pkgDir)) return { block: false };
    const detail = p !== undefined ? `path ${p}` : "no resolvable path (anchor-based edit)";
    return mutationGate(state, toolName, detail);
  }

  return { block: false }; // fail-open : tools inconnus / lecture seule
}
