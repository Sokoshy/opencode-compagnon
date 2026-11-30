# 06 — Journal des fixes de review

Ce journal relie chaque finding de review au correctif appliqué et au test qui
le couvre. Il documente la branche `fix/review-findings` ; les correctifs sont
réunis dans le commit de fix de cette branche (`a222fb0` → `f242527` →
`a313613` sont les commits antérieurs).

État vérifié : `bun test` → **318 pass, 0 fail, 16 fichiers** ; `bun run
typecheck` → code de sortie 0.

## 1. Finding → correctif → test

| # | Finding | Correctif | Test(s) |
|---|---|---|---|
| 1 | Le build log pouvait écraser les sections suivantes de `progress.md` et n'était pas atomique. | `mergeBuildLog` s'arrête au prochain titre et réattache la queue intacte ; titre exact `## Build log` uniquement ; écriture par fichier temporaire + `rename`, UTF-8 strict, refus des symlinks. | `capture.test.ts` (merge, titres voisins, queue), `capture-glue.test.ts` (flush → build log). |
| 2 | Le deck/les concepts pouvaient être réécrits sans changement ou après un échec de sauvegarde. | Flush no-op si rien n'a changé ; `flushCapture` retourne `ok:false` en échec ; `flushSession` remet les mutations dans le buffer et ne consomme pas le drapeau de tour ; `writeConcepts` et build log seulement après succès. | `capture.test.ts`, `capture-glue.test.ts`. |
| 3 | Le gate vivait dans un état global : une session pouvait armer ou créditer une autre. | `gateStates = Map<sessionID, GateState>`, `gateFor(sid)` partout (commande, permission, approbation) ; `off` et `session.deleted` suppriment l'entrée. | `command.test.ts` (« gate and ship are per session »), `permission-gate.test.ts` (off/on), `off.test.ts` (« gate is per session »). |
| 4 | Une évaluation de permission multi-ressources n'inspectait que `resources[0]`. | `permissionGateInputs` collecte `metadata` + **toutes** les ressources ; chaque commande shell est analysée, chaque chemin vérifié ; une seule décision `decide` par événement (≤ 1 point de budget). | `permission-gate.test.ts` (« multi-resources »). |
| 5 | Une commande shell sans commande inspectable pouvait passer en allow. | `SHELL_UNINSPECTABLE` : deny explicite si aucune chaîne de commande n'est fournie. | `permission-gate.test.ts` (« shell without an inspectable command »). |
| 6 | Le shape-check niveau ≥ 3 laissait passer un edit sans texte ajouté (fail-open). | `SHAPE_UNAVAILABLE` : un edit de code sans texte vérifiable est refusé ; `metadata.diff`, `metadata.files[].content` et `metadata.file.content` sont aussi collectés. | `permission-gate.test.ts` (« shape: level 3 edit without provable added text is refused »), `gate.test.ts` (canaux de texte). |
| 7 | Les approbations étaient globales : une session pouvait consommer l'approbation d'une autre. | Flags et clés par session (`sessionKeys`, `stepApproved(sid)`, `consumeStep`, `clearSession`) ; le flush d'une session ne crédite/déconsomme pas l'autre. | `question.test.ts` (flags par session), `off.test.ts` (« approval in A is not credited by B »). |
| 8 | `form.created` n'était pas suivi : un formulaire non-question ou d'une autre session pouvait approuver. | `questionForms` enregistre id/session/tool/question seulement pour `metadata.kind === "question"` ; `form.replied` exige un formulaire suivi de la même session ; `form.cancelled` retire le suivi sans révoquer. | `question.test.ts` (form.created/replied), `off.test.ts` (« non-question replies never approve »). |
| 9 | Les deux canaux d'approbation utilisaient des clés non corrélées, d'où un double lancement possible. | `form.created` mémorise `metadata.tool.id` ; `form.replied` et `execute.after` partagent alors `question:<tool.id>` ; le second signal constate `stepApproved` et consomme la clé. | `off.test.ts` (« same tool id approve once (both orders) »), `question.test.ts`. |
| 10 | `execute.after` ne reconnaissait pas les réponses natives `answers: string[][]`. | `answersContainImplement` aplatit uniquement les tableaux de chaînes et exige la valeur exacte ; `output.answers` et `metadata.answers` acceptés. | `question.test.ts` (« native answers flattened »). |
| 11 | `takeUnreported` était appelé dans un hook `prompt` et stocké dans `pendingQuizReports`, avec perte possible et double chemin. | `takeUnreported` est appelé au début de `context`, poussé dans le même `event.system` avant le retour du profil inactif ; `pendingQuizReports` supprimé ; pas de hook `prompt`. | `coherence.test.ts` (« context takes unreported once… »), `scaffold.test.ts` (« no prompt hook »). |
| 12 | Des événements d'un autre projet pouvaient flusher, rappeler, approuver ou nettoyer la session courante. | `sameLocation(event)` compare `event.location.directory` à `ctx.location.directory` sur `form.*`, `step.ended`, `execution.succeeded`, `idle`, `deleted` ; location absente acceptée, malformée refusée. | `off.test.ts` (« events from another project never… »). |
| 13 | `/compagnon off` n'annulait pas un builder en cours et laissait des états de session. | `builder.cancel(sid)` interrompt et retire les enfants, sans rapport ; `off` vide le buffer, supprime `lastQuestions`, `gateStates`, approvals et formulaires suivis. | `off.test.ts` (« off cancels an active builder without a report »). |
| 14 | Le builder rapportait un diff working tree global, sans baseline. | `vcs.diff` avant le prompt (baseline) et après ; `diffSince` ne garde que les signatures modifiées ; le rapport déclare que le diff peut inclure des changements antérieurs. | `builder.test.ts` (baseline/diff, rapport). |
| 15 | Deux `start()` concurrents du dashboard pouvaient créer deux listeners ; `stop()` pendant `start()` laissait un socket. | Promesse `starting` partagée ; génération incrémentée par `stop()` ; un start qui voit la génération changer ferme son socket et retourne `null`. | `server.test.ts` (« concurrent start », « stop during start »). |
| 16 | Le dashboard pouvait réutiliser un serveur d'une autre version et la page n'avait pas de défense clickjacking. | BUILD = sha1(page + `dashboard-server.ts` + `deck.ts` + `config.ts`) ; réutilisation same-BUILD seulement ; `owned()`/`detached` ; CSP `frame-ancestors 'none'` + `X-Frame-Options: DENY`. | `server.test.ts` (BUILD, reuse, CSP), `dashboard-lifecycle.test.ts` (detached). |
| 17 | Une sauvegarde de config en échec laissait l'objet en mémoire désynchronisé ; le reset devait rester sans écriture en cas d'empreinte périmée. | `level`/`mode` restaurent l'ancienne paire et répondent `not saved` ; `reset` exige l'empreinte, sauvegarde puis remplace atomiquement, refuse `stale`/autre projet. | `command.test.ts` (« failed save and restore »), `reset.test.ts`, `coherence.test.ts`. |
| 18 | Les tests du scaffold pouvaient écrire dans le vrai `~/.compagnon` (Bun cache `os.homedir()`). | Mock de `node:os` avant l'import dans `scaffold.test.ts`/`off.test.ts`, `mkdtemp` par test ; `server.test.ts` sur ports éphémères + page unique. | `scaffold.test.ts`, `off.test.ts`, `server.test.ts`. |
| 19 | Plusieurs bypass bash : substitution de commande, options attachées, `git -c`, `xargs`, `-t`, `sed w/W/e`, `>&` fichier, `source`/`.`, scripts d'interpréteur non marqués. | Scanner complété (substitutions, options courtes, cibles `-t`, provenance par segment, `source`/`.` mutants, `sed -f/w/W/e`, `git -c`, `xargs` basename, `>&` réel vs fd-dup) ; `pkgDir` retiré des zones exemptes. | `gate.test.ts` review 1–14, audits F1/C1/F2, `permission-gate.test.ts`. |
| 20 | Une parenthèse/`f()` mal formée pouvait boucler ou faire tomber l'analyse. | `findMatchingParen` et consommation explicite de la parenthèse ; profondeur bornée (`MAX_SCAN_DEPTH`), erreurs converties en `mutating: true`. | `gate.test.ts` (« review 1: fonction/tableau/commentaire terminent »). |

## 2. Ce que la review a confirmé comme déjà correct

- Gate off par défaut, deny-only, `MUTATION_BUDGET = 10`, `ship` sans changement
  de `enabled`, bornes 24 h.
- Exemptions `.compagnon/**` et `~/.compagnon/**`, carve-outs `.gitignore`/`.git`,
  refus des symlinks et hardlinks.
- Refus d'un `question` complété sans preuve exacte ; `form.created` et
  `form.cancelled` n'approuvent jamais ; pending/restart/compact n'approuvent
  jamais.
- Builder en session enfant, modèle hérité, `subagent:* = deny`, retrait dans
  `finally`, bypass du gate limité à la session enfant suivie.
- `ctx.ui` jamais accédé ; `config.gate` jamais lu ; off/on sans écriture disque ;
  reset limité aux trois notes + sauvegarde.

## 3. Limites restantes

Ces limites sont réelles après les correctifs ; elles sont acceptées pour cette
passe et documentées dans les documents 00, 02, 04 et 05.

1. **Le gate est pédagogique, pas une frontière de sécurité.** `codemode` passe
   toujours, les tools inconnus sans chemin restent fail-open, le parser bash
   n'est pas un shell complet.
2. **Scripts à shebang direct non couverts.** `./script.sh` ou un binaire
   arbitraire n'est pas marqué mutant.
3. **`source`/`.` refusés quand le gate est armé.** Conservateur, faux positifs
   possibles.
4. **Asymétrie d'exemption shell dans `permission-gate.ts`.** La
   pré-vérification `bashAllowsWithoutBudget` vérifie les cibles exemptées mais
   pas la provenance (`fromCommand`/`cmdTargets`) que `decide()` exige ; une
   redirection exempte peut blanchir une commande mutante sans cible au stade
   permission. Piste : réutiliser la même condition que `decide`.
5. **Actions inconnues.** Une action inconnue sans ressource path-like reste
   fail-open ; la table `CANONICAL_TOOLS` doit être maintenue à chaque nouveau
   nom OpenCode.
6. **Faux positifs bash.** `ssh`/`scp`, gestionnaires de paquets, archiveurs,
   compilateurs, commandes inconnues avec `-o`/`--output` peuvent être refusés
   en lecture seule.
7. **`question` runtime dépend de l'hôte.** Si le résultat réel n'expose pas la
   valeur exacte, seul `form.replied` approuve.
8. **Texte libre exact.** Un texte personnalisé valant exactement
   `Implement this step` est indistinguable d'une option.
9. **`mode sidecar|inline|light` descriptif et niveau 0–5 non injecté.** Le
   niveau sert au shape-check ≥ 3 ; le reste du dial est une consigne.
10. **Diff builder.** Le diff est une photographie du working tree depuis la
    baseline ; il peut inclure des changements antérieurs si le builder touche
    un fichier déjà modifié. Le rapport le dit et demande validation.
11. **Rapport builder = DATA.** L'étiquette n'est pas une garantie technique :
    un fichier modifié peut contenir une injection destinée au parent.
12. **Cleanup best-effort.** Un `remove`/`interrupt` en échec peut laisser un
    enfant orphelin ; les sets sont vidés, donc plus de bypass ni de rapport.
13. **`config.builder` ignoré.** Le builder reste le subagent natif.
14. **Off mémoire seulement.** Un reload efface off/on, gates, budgets, ships et
    approvals ; le disque n'est pas touché.
15. **Phase 9 TUI non faite.** Aucune interface terminal dédiée.
16. **Pas de lockfile.** `@opencode/plugin` reste en `^2.0.7` (résolu `2.4.3`) ;
    `@types/node` est borné en `^26.6.11`.

## 4. Vérification

```sh
cd /home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon
bun run typecheck
bun test
```

Résultat attendu et constaté : typecheck `0`, `318 pass`, `0 fail`, `16 files`.
Les 16 fichiers et leurs 318 tests sont détaillés dans
[05-development-testing.md](05-development-testing.md) §5.
