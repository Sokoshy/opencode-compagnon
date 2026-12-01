# 05 — Développement, tests et vérification

> Portée : branche `fix/review-findings`, package `opencode-compagnon` `0.1.0`.
> Le commit source est `a222fb0` (`feat: port pi-compagnon to OpenCode V2`) ;
> les commits `f242527` (documentation) et `a313613` (tests sandbox) le
> complètent. Les correctifs de review sont dans l'arbre de travail, non
> commités. En cas d'écart entre ce document et le code, le code fait foi.
>
> Les autres documents couvrent l'architecture ([01](01-architecture.md)), les
> commandes et outils ([02](02-commands-tools-question.md)), l'état, la capture
> et le dashboard ([03](03-state-capture-dashboard.md)), le gate, le builder et
> la sécurité ([04](04-gate-builder-security.md)), et le journal des fixes
> ([06](06-review-fixes.md)).

## 1. Prérequis

| Élément | Version / contrainte | Constat |
|---|---|---|
| OpenCode | V2, testé avec `2.4.3` | `opencode --version` → `v2.4.3` |
| Bun | runtime et test runner | `bun --version` → `1.4.5` |
| Node.js | types et outils ; `@types/node` | `node --version` → `v26.13.1` ; types `26.6.11` |
| TypeScript | `^5.9.3`, strict, `noEmit` | `5.9.3` installé |
| SDK | `@opencode/plugin` `^2.0.7` | résolu en `2.4.3` dans `node_modules` |
| Dépendances runtime | le SDK uniquement | `dependencies` ne contient que `@opencode/plugin` |

Le paquet n'a **aucune dépendance runtime hors SDK**. Les seules dépendances de
développement sont `typescript` et `@types/node` (borné à `^26.6.11` pour la
reproductibilité). Aucun lockfile n'est versionné.

Caractéristiques du projet :

- TypeScript strict, modules `ESNext`, `moduleResolution: "bundler"`,
  `allowImportingTsExtensions: true`, `noEmit: true`.
- Les imports source utilisent l'extension `.ts` explicite.
- `package.json` n'expose que `"."` → `./src/index.ts` : **pas de build, pas de
  `dist/`**. OpenCode/Bun charge directement la source TypeScript.
- `tsconfig.json` inclut `src/**/*.ts` et `tests/**/*.ts` : le typecheck couvre
  aussi les tests.

## 2. Installation locale

### 2.1 Déclaration dans la configuration OpenCode

Ajouter le dossier du paquet à la liste `plugins` de la configuration
`opencode.json` ou `opencode.jsonc` :

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./compagnon"]
}
```

Le chemin `./compagnon` suppose que la configuration se trouve à la racine
`Plugins/`, à côté du dossier `compagnon/`. Puis, dans le paquet :

```sh
cd /home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon
bun install
```

Et recharger OpenCode (§4).

### 2.2 Shim de développement, hors dépôt

Pour l'auto-découverte par projet, le shim utilisé pendant le développement est
placé **hors du dépôt `compagnon`**, dans le projet parent :

```text
Plugins/.opencode/plugins/compagnon.ts
```

Son contenu est une seule ligne :

```ts
export { default } from "../../compagnon/src/index.ts";
```

Le shim réutilise le `node_modules` du paquet ; il ne déclare aucune dépendance.
Ce n'est **pas** une installation publiable : le chemin relatif ne survit ni à
`npm pack`, ni à un clone qui ne place pas les deux dossiers côte à côte, et il
contourne la résolution de paquet. Pour une installation destinée à d'autres
utilisateurs, utiliser une déclaration de paquet (`plugins:
["opencode-compagnon"]`, un tarball ou un chemin local explicite).

### 2.3 Ce que le chargement enregistre

Au `setup`, le plugin :

- enregistre la commande `/compagnon` (toujours présente, même en off) ;
- enregistre les skills `compagnon` et `compagnon-review` ;
- enregistre l'agent `compagnon-builder` ;
- enregistre les outils `compagnon_lesson`, `compagnon_items`,
  `compagnon_answer` et les hooks d'apprentissage ;
- ne démarre pas le dashboard au setup ; il démarre silencieusement à la
  première `compagnon_lesson create`, et initialise le gate **off**, en mémoire,
  par session.

`config.dashboard` est lu une seule fois au `setup` : changer le port dans
`~/.compagnon/opencode/config.json` nécessite un reload. `config.gate`
n'alimente jamais l'état du gate.

## 3. Commandes de base

Toutes les commandes se lancent depuis le dossier du paquet :

```sh
cd /home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon
```

| Commande | Rôle | Résultat attendu |
|---|---|---|
| `bun install` | installe le SDK et les dépendances de développement | `node_modules/` créé ou à jour |
| `bun run typecheck` | `tsc --noEmit` sur `src/` et `tests/` | code de sortie `0`, aucune erreur |
| `bun test` | exécute toute la suite | `347 pass`, `0 fail`, `18 files` |
| `bun test tests/gate.test.ts` | exécute un seul fichier | passe selon le fichier ciblé |

Résultat vérifié sur `fix/review-findings` :

```text
$ bun run typecheck
$ tsc --noEmit
# code de sortie 0

$ bun test
bun test v1.4.5 (a7733435c)

 347 pass
 0 fail
Ran 347 tests across 18 files. [1.59s]
```

Le total de 347 correspond aux 347 tests répartis dans les 18 fichiers.
Le temps d'exécution dépend de la machine.

### Isolation des tests

Les tests ne doivent jamais écrire dans le vrai `~/.compagnon/opencode/` :

- `tests/scaffold.test.ts` et `tests/off.test.ts` importent le plugin après
  avoir mocké `node:os` (`mock.module("node:os", ...)`) avec un `homedir()`
  temporaire. Bun met `os.homedir()` en cache ; un simple `HOME` temporaire ne
  suffit pas.
- Les tests des modules purs travaillent dans des répertoires
  `fs.mkdtempSync(...)`.
- `tests/server.test.ts` ouvre de vrais sockets mais sur des **ports
  éphémères** obtenus par `listen(0)`, avec une page unique par test ; aucun
  port fixe ne peut entrer en collision.
- Les tests de commande et de lifecycle simulent `createDashboard` et
  `openBrowser`.

Pour un test manuel qui écrit vraiment (leçon, quiz, carte), lancer une
instance OpenCode avec un `HOME` temporaire ou accepter que les données aillent
dans le deck global réel.

## 4. Rechargement et vérification du chargement

### 4.1 Recharger

Dans le TUI OpenCode :

```text
/reload
```

Depuis le CLI/API :

```sh
opencode api post /api/location/reload \
  --param 'location[directory]=/home/sokoslay/Documents/Projects/Opencode/Plugins'
```

`opencode reload` est aussi disponible comme commande CLI directe.

Le endpoint `location.reload` répond `204`, reconstruit toutes les locations
chargées, annule les permissions et formulaires en attente, et laisse les
sessions continuer avec de nouveaux services à la prochaine frontière d'étape.
Il ne déclare pas de paramètre `location` : le `--param` ci-dessus est sans
effet sur ce endpoint ; pour la session courante, `/reload` dans le TUI est la
voie la plus directe.

Le reload appelle le cleanup du plugin : le dashboard est arrêté et **tout
l'état mémoire est perdu** (sessions off, gates par session, budgets, ships,
approbations dédupliquées). Le disque n'est pas modifié par le reload.

### 4.2 Vérifier les quatre surfaces

Les listes sont filtrées par location. Utiliser la location du **projet
OpenCode** — celle qui contient `opencode.json(c)` ou `.opencode/plugins/` —
et non nécessairement le dossier du paquet. Avec le shim, c'est `Plugins/` :

```sh
LOCATION=/home/sokoslay/Documents/Projects/Opencode/Plugins

# plugin.list
opencode api plugin.list \
  --param "location[directory]=$LOCATION" \
  | jq '.data[] | select(.id == "compagnon") | {id, state}'

# command.list
opencode api command.list \
  --param "location[directory]=$LOCATION" \
  | jq '.data[] | select(.name == "compagnon")'

# skill.list
opencode api skill.list \
  --param "location[directory]=$LOCATION" \
  | jq '.data[] | select(.id | startswith("compagnon")) | {id, name}'

# agent.list
opencode api agent.list \
  --param "location[directory]=$LOCATION" \
  | jq '.data[] | select(.id == "compagnon-builder") | {id, name, mode}'
```

Forme attendue :

```json
{"id":"compagnon","state":{"status":"active"}}
{"name":"compagnon","description":"Compagnon OpenCode V2"}
{"id":"compagnon","name":"compagnon"}
{"id":"compagnon-review","name":"compagnon-review"}
{"id":"compagnon-builder","name":"compagnon-builder","mode":"subagent"}
```

Avec le shim, `plugin.list` expose en plus une source locale dont le `path`
pointe vers `.opencode/plugins/compagnon.ts`. C'est le chemin du loader, pas
celui de `src/index.ts` ; c'est normal.

Si une liste est vide ou si `compagnon` n'est pas actif :

1. vérifier que la configuration ou le shim pointe vers le bon dossier ;
2. vérifier que `bun install` a été exécuté dans `compagnon/` ;
3. vérifier les warnings `[compagnon] ... failed` dans les logs OpenCode : les
   enregistrements sont **warn-only** ;
4. vérifier que le reload et les requêtes visent la même location.

## 5. Structure des tests

La suite vit dans `tests/`, utilise `node:test` et `node:assert/strict`, et est
exécutée par Bun. Les fichiers chargent le plugin avec un `Plugin.Context`
simulé ou testent les modules purs directement.

| Fichier | Tests | Couverture principale |
|---|---:|---|
| `scaffold.test.ts` | 8 | Phase 0 : `/compagnon` toujours enregistrée, skills, restauration sur `context`, relecture fraîche, profil inactif/absent, compaction, absence de hook `prompt`, sandbox `node:os`. |
| `deck.test.ts` | 26 | Deck global et SM-2 : leçon → quiz → carte manquée, intervalles, cartes dues, progression, réponses masquées, une seule leçon live, `gradeCard`, `dueCards`, validation, concepts, sauvegarde atomique, quarantaine, verrou inter-processus, réponse hors bornes. |
| `state.test.ts` | 39 | Découverte de `.compagnon`/legacy dans la frontière Git, worktrees, priorité du state le plus proche, symlinks refusés, profil actif/paused, onboarding, compaction, restauration sans écriture, config. |
| `gate.test.ts` | 55 | Niveaux 0–5, outils d'écriture, analyse bash, matrice gate/approbation/ship/budget, shape-check, canaux de texte, review 1–14 (substitution, options attachées, redirections, `git -c`, `xargs`, `-t`, `sed`, `pkgDir`, DoS `f()`), cohérence `syncLevelMode`. |
| `reset.test.ts` | 24 | Aperçu et confirmation, empreinte, sauvegarde, remplacement atomique, state imbriqué/legacy/sans Git/partiel, confirmation périmée, autre projet, symlinks, fichiers non réguliers, échecs, aucun accès au deck global. |
| `capture.test.ts` | 28 | Capture pure : `collectMutations`, `flushCapture`, `captureNote`, concepts shaky, fusion du build log (sections préservées, titres voisins, queue réattachée). |
| `server.test.ts` | 11 | Serveur HTTP : UTF-8 coupé, POST avorté, anti-fuite, CSP/clickjacking, Host/Origin, traversée, corps > 1 Mo, `start()` concurrent, réutilisation same-BUILD, `stop()` pendant `start()`, BUILD page+deck/config. Ports éphémères. |
| `question.test.ts` | 16 | Contrat exact : libellés, `FALLBACK_TEXT`, `form.created`/`form.replied`/`form.cancelled`, `execute.after`, `answers` natives, `approveOnce`, listener/fallback, flags par session, absence de `compagnon_question`. |
| `tools.test.ts` | 7 | Outils Phase 3 : schémas JSON stricts, pipeline réel, erreurs douces, no-op off, guideline système. |
| `command.test.ts` | 7 | `/compagnon` : `learn`, `status`, gate/ship par session, `model`, `worktree`, échec de sauvegarde level/mode/model/worktree, commande encore enregistrée off. |
| `permission-gate.test.ts` | 28 | Glue Phase 4 : mapping, extraction, multi-ressources, gate off/on par session, exemptions, budget, ship/expiration, off, shape-check avant budget (dont absence de texte), deny-only, `config.gate` jamais chargé, `status`. |
| `builder.test.ts` | 33 | Builder Phase 6 : upsert, texte d'étape, diff borné et baseline, modèle configuré vs hérité, worktree (apply/remove, échec d'apply, échec builder avec/sans changements, annulation, `session.deleted`, cleanup), ordre create/switch/prompt/wait/context/diff/remove/report, échecs, approbation → builder, bypass enfant, suppression de session. |
| `model.test.ts` | 3 | `parseModelRef`/`formatModelRef` : provider/model, variantes, IDs avec `/`, références invalides, fallbacks. |
| `capture-glue.test.ts` | 21 | Glue Phase 5 : canonicalisation, buffer par session, build log, `flushSession` + retry, rappel des cartes dues, vrais hooks `execute.after`, `step.ended`, `execution.succeeded`, `idle`, cleanup. |
| `dashboard-lifecycle.test.ts` | 10 | Cycle Phase 7 : cache/fallback, aucun démarrage à la construction, `start` notifie sans navigateur, `open` démarre/ouvre, auto-start silencieux, `detached`, `stop` idempotent, erreurs avalées, cleanup. |
| `off.test.ts` | 11 | Phase 8 : off silence tout, disque/reload intacts, annulation builder sans rapport, off avant approbation, suppression de session, `form.created`/clé unifiée, approbations non créditées entre sessions, location filter, gate par session. |
| `coherence.test.ts` | 8 | Cohérence finale : format du rapport quiz, `takeUnreported` une seule fois dans `context`, livraison même profil inactif, off ne consomme rien, `setLearningModeLine`, pause/resume, reset par commande. |
| `worktree.test.ts` | 11 | Mode worktree du builder (`builderWorktree`) : miroir du tree sale (suivis + untracked), commit baseline, patch et apply au main, apply depuis la racine Git quand `cwd` est un sous-dossier, binaire non-UTF-8, conflit réel → worktree + patch conservés, échec builder avec/sans changements, `off`/`session.deleted`/cleanup → suppression forcée. Répertoires Git temporaires (`mkdtemp`), pas de vrai `~/.compagnon/opencode`. |

Total : **347 tests dans 18 fichiers**, dont la suite worktree (§8).

Conventions à respecter en ajoutant un test :

- importer `node:test` et `node:assert/strict` ; Bun exécute les fichiers
  `tests/*.test.ts` ;
- pour charger le plugin, mocker `node:os` **avant** l'import (Bun cache
  `os.homedir()`), ou passer un répertoire temporaire aux modules purs ;
- ne pas ouvrir de port fixe : utiliser `listen(0)` puis libérer, ou simuler
  `createDashboard`/`openBrowser` ;
- garder les tests déterministes : répertoires `mkdtemp`, horloges injectées
  quand le module le permet, pas de dépendance à l'ordre entre fichiers ;
- le commentaire `// @ts-expect-error` sur l'import dynamique de `bun:test` est
  nécessaire parce que `tsconfig.json` ne charge que les types Node.

## 6. Workflow de contribution

1. **Lire le code et les tests concernés.** Les modules purs (`deck`, `gate`,
   `question`, `capture`, `state`, `reset`) sont testables sans OpenCode ; les
   gluons (`index`, `permission-gate`, `learning`, `builder`,
   `dashboard-lifecycle`) se testent avec un `Plugin.Context` simulé.
2. **Modifier `src/` et les tests ensemble.** Toute logique non triviale
   (branche, boucle, parsing, sécurité, écriture disque) doit laisser un test ou
   un auto-contrôle.
3. **Typecheck :**

   ```sh
   bun run typecheck
   ```

4. **Tests ciblés, puis suite complète :**

   ```sh
   bun test tests/question.test.ts
   bun test
   ```

   Attendu : `347 pass`, `0 fail`, `18 files` tant que la suite n'a pas changé.

5. **Recharger** avec `/reload` ou l'appel API du §4. Un reload est nécessaire
   après toute modification de `src/index.ts` ou des modules importés au
   `setup`.
6. **Smoke test dans une session OpenCode :**

   ```text
   /compagnon status
   ```

   puis appeler l'outil sans argument :

   ```text
   compagnon_answer({})
   ```

   Résultat attendu : `pass: nothing to grade (need quiz_id+chosen_index, or
   card_id+grade).` Cela prouve que l'outil est enregistré et que le chemin doux
   ne lève pas.

   Vérifier aussi le off/on :

   ```text
   /compagnon off
   compagnon_answer({})   → "compagnon off for this session."
   /compagnon on
   ```

7. **Vérifier les quatre listes** du §4 : `plugin.list`, `command.list`,
   `skill.list`, `agent.list`. `plugin.list` seul ne suffit pas : les
   enregistrements sont warn-only.
8. **Vérifier Git** : `git status`, `git diff`, aucun `node_modules/`, aucun
   shim, aucun log. Le shim est hors dépôt et ne doit pas être ajouté au paquet.

### Ne pas polluer le vrai `~/.compagnon/opencode`

Les tests automatisés sont sandboxés. Pour un smoke manuel qui crée une leçon,
un quiz ou une carte, utiliser un `HOME` temporaire pour l'instance OpenCode, ou
un projet jetable et nettoyer ensuite le deck global. Ne pas lancer de script
ad hoc important le plugin sans mock de `node:os` : `learning.ts` calcule
`DECK_DIR = compagnonDir()` à l'import, donc le vrai home serait utilisé.

## 7. État Git

| Élément | Valeur |
|---|---|
| Dépôt | `/home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon` |
| Branche | `fix/review-findings` |
| Commit source | `a222fb0` — `feat: port pi-compagnon to OpenCode V2` (2026-11-30 18:49:27 +0100) |
| Documentation | `f242527` — `docs: add project documentation` (2026-11-30 20:04:31 +0100) |
| Tests sandbox | `a313613` — `test: sandbox scaffold home` (2026-11-30 20:35:17 +0100) |
| Correctifs de review | commit de fix sur la branche `fix/review-findings` (`src/`, `tests/`, documentation, skills, `package.json`) |
| Racine | `a222fb0` est le commit racine |
| Remote | aucun (`git remote -v` vide) |
| Ignorés | `node_modules/`, `*.log`, `.DS_Store` (`.gitignore`) |
| Shim | `Plugins/.opencode/plugins/compagnon.ts`, **hors** du dépôt |

La branche `fix/review-findings` part de `a313613` ; les modifications de review
sont présentes dans l'arbre de travail et ne doivent pas être attribuées aux
commits ci-dessus. Le journal [06-review-fixes.md](06-review-fixes.md) documente
chaque correctif et son test.

## 8. Limites connues et non-faits

- **Phase 9 (TUI) non faite.** Aucune interface terminal dédiée. L'interaction
  passe par `/compagnon`, les skills, `question` et le dashboard HTML.
- **Gate heuristique, pas une barrière de sécurité.** `codemode` passe
  toujours, les scripts à shebang direct ne sont pas couverts, les actions
  inconnues sans chemin restent fail-open, et l'analyse bash a des faux
  positifs/négatifs assumés. Voir [04](04-gate-builder-security.md) §9.
- **`source`/`.` refusés quand le gate est armé.** Comportement conservateur,
  faux positifs possibles pour des scripts légitimes.
- **`question` runtime exact non prouvé.** Les tests simulent les événements ;
  si le résultat réel de `question` n'expose pas `Implement this step`, seul
  `form.replied` peut approuver.
- **Texte libre exact.** Un texte personnalisé saisi exactement
  `Implement this step` est indistinguable d'une option.
- **`mode sidecar|inline|light` descriptif.** Seul `mode off` coupe le rappel de
  cartes dues ; le niveau 0–5 n'est pas injecté dans le contexte et ne coupe pas
  les hooks. Le niveau sert au shape-check ≥ 3.
- **Rapport builder = DATA, pas confiance.** Le texte, le diff et l'étape sont
  interpolés dans un synthetic marqué « DATA ». Le diff est une photographie du
  working tree et peut inclure des changements antérieurs au run. Le rapport est
  borné (20 fichiers / 50 k caractères de diff, 20 k de texte) et doit être
  validé par l'apprenant.
- **Cleanup best-effort.** Les souscriptions sont interrompues et les buffers
  vidés, mais `session.remove`/`interrupt` ne sont pas attendus ; un échec peut
  laisser une session enfant orpheline.
- **`builderModel` optionnel.** `provider/model[#variant]` est lu à chaque run ;
  vide ou invalide retombe sur le modèle du parent. Aucun reload n'est requis.
- **Mode worktree du builder.** `builderWorktree`
  (défaut `auto`, `/compagnon worktree auto|on|off`) : le builder tourne dans un
  worktree Git jetable, patch appliqué au main avant suppression ; échec
  d'apply → worktree + patch conservés (aucun code perdu, chemins dans le
  rapport). Limites : dépendances absentes d'un worktree frais
  (`node_modules`/`.venv`/`target` — tests seulement si présents, sinon le
  rapport le dit, tests de référence dans le main), conflit d'apply si le main
  bouge, miroir du tree sale figé au début du run, apply concurrents entre
  sessions. Voir [04](04-gate-builder-security.md) §8.8.
- **Off mémoire seulement.** `/compagnon off` n'est pas persisté ; un restart ou
  un `/reload` remet la session en mode normal. Le off supprime l'état de gate
  de la session, donc un `on` ne réactive pas un gate précédemment armé.
- **Notification dashboard via prompt.** `Dashboard: <url>` et `Dashboard
  unavailable.` passent par `ctx.session.prompt`, pas par `synthetic`.
- **Pas de lockfile.** `@opencode/plugin` est déclaré en `^2.0.7` et résolu en
  `2.4.3` ici, mais aucune version n'est verrouillée par le dépôt ; `@types/node`
  est borné en `^26.6.11`.

## 9. Checklist de release

- [ ] Partir d'un clone propre ou d'un répertoire temporaire ; ne pas réutiliser
      un `node_modules` douteux.
- [ ] `bun install` ; vérifier la version résolue de `@opencode/plugin` et
      décider si un lockfile doit être versionné pour la reproductibilité.
- [ ] `bun run typecheck` → code de sortie 0.
- [ ] `bun test` → `347 pass`, `0 fail`, `18 files` (ou mettre à jour ce document
      et le total si la suite a changé).
- [ ] Vérifier qu'aucun test n'a écrit dans le vrai `~/.compagnon/opencode/` (liste ou
      horodatage avant/après, ou exécution avec un `HOME` temporaire).
- [ ] Installer avec la configuration propre (`plugins`), **pas** avec le shim,
      puis `/reload`.
- [ ] Vérifier `plugin.list`, `command.list`, `skill.list`, `agent.list` et
      l'absence de warnings `[compagnon] ... failed`.
- [ ] Smoke : `/compagnon status`, `compagnon_answer({})`, `/compagnon off` puis
      `compagnon_answer({})`, `/compagnon on`.
- [ ] Vérifier les sous-commandes qui persistent (`level`, `mode`) et celles qui
      restent mémoire (`gate`, `ship`), puis un reload pour confirmer la remise
      à zéro.
- [ ] Vérifier le dashboard : `on`, URL loopback, `off`, puis reload (le
      dashboard doit être arrêté). Vérifier aussi un second `on` : même URL,
      navigateur non rouvert.
- [ ] Vérifier `package.json` : nom, version, `exports`, `dependencies`,
      scripts, `@types/node` borné. Si publication : décider source TS ou build
      `dist/` et tester le paquet installé depuis le registre/tarball.
- [ ] `git status` et `git diff` : aucun secret, aucun `node_modules/`, aucun
      log, aucun shim ; seuls les fichiers voulus sont ajoutés.
- [ ] Mettre à jour les limites connues (§8), les documents 00–06 et le journal
      [06-review-fixes.md](06-review-fixes.md) si le comportement change.
- [ ] Committer et taguer la release ; ne pas publier le shim de développement.
