# 05 — Développement, tests et vérification

> Portée : commit `a222fb0` (`feat: port pi-compagnon to OpenCode V2`), branche
> `main`, package `opencode-compagnon` `0.1.0`. En cas d'écart entre ce document
> et le code, le code fait foi.
>
> Les autres documents couvrent l'architecture ([01](01-architecture.md)), les
> commandes et outils ([02](02-commands-tools-question.md)), l'état, la capture
> et le dashboard ([03](03-state-capture-dashboard.md)), le gate, le builder et
> la sécurité ([04](04-gate-builder-security.md)).

## 1. Prérequis

| Élément | Version / contrainte | Constat au commit |
|---|---|---|
| OpenCode | V2, testé avec `2.4.3` | `opencode --version` → `v2.4.3` |
| Bun | runtime et test runner | `bun --version` → `1.4.5` |
| Node.js | types et outils ; `@types/node` | `node --version` → `v26.13.1` ; types `26.6.11` |
| TypeScript | `^5.9.3`, strict, `noEmit` | `5.9.3` installé |
| SDK | `@opencode/plugin` `^2.0.7` | résolu en `2.4.3` dans `node_modules` |
| Dépendances runtime | le SDK uniquement | `dependencies` ne contient que `@opencode/plugin` |

Le paquet n'a **aucune dépendance runtime hors SDK**. Les seules dépendances de
développement sont `typescript` et `@types/node`.

Caractéristiques du projet :

- TypeScript strict, modules `ESNext`, `moduleResolution: "bundler"`,
  `allowImportingTsExtensions: true`, `noEmit: true`.
- Les imports source utilisent l'extension `.ts` explicite.
- `package.json` n'expose que `"."` → `./src/index.ts` : **pas de build, pas de
  `dist/`**. OpenCode/Bun charge directement la source TypeScript.
- `tsconfig.json` inclut `src/**/*.ts` et `tests/**/*.ts` : le typecheck couvre
  aussi les tests.
- Aucun `bun.lock`/`bun.lockb` n'est versionné à ce commit. `bun install`
  résout `@opencode/plugin` selon `^2.0.7` ; la reproductibilité exacte n'est
  donc pas garantie par le dépôt (voir §9).

## 2. Installation locale

Deux méthodes de chargement existent. Les deux supposent que les dépendances du
paquet sont installées.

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
`Plugins/`, à côté du dossier `compagnon/`. Si la configuration est ailleurs,
utiliser un chemin absolu ou un chemin relatif correct.

Puis, dans le paquet :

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

Le chemin part de `Plugins/.opencode/plugins/` et remonte de deux niveaux pour
atteindre `Plugins/compagnon/src/index.ts`. Le shim réutilise le `node_modules`
du paquet ; il ne déclare aucune dépendance lui-même.

**Pourquoi ce n'est pas une installation publiable :**

- le chemin relatif `../../compagnon` n'existe que dans cette arborescence de
  travail ; il ne survit ni à `npm pack`, ni à une installation depuis un
  registre, ni à un clone qui ne place pas les deux dossiers côte à côte ;
- le shim est en dehors du dépôt et n'est pas versionné avec le paquet ; il ne
  fait pas partie de son `package.json` ni de ses fichiers publiés ;
- il contourne la résolution de paquet et son champ `exports` : aucun nom de
  paquet, aucune version, aucune garantie de compatibilité ;
- il ré-exporte de la source TypeScript et dépend du loader TS de
  OpenCode/Bun ainsi que du `node_modules` local.

C'est donc un **loader de développement** pour itérer sans réinstaller. Pour une
installation destinée à d'autres utilisateurs, utiliser une déclaration de
paquet (`plugins: ["opencode-compagnon"]`, un tarball ou un chemin local
explicite) et décider du format publié (source TS ou build JS, voir §9).

### 2.3 Ce que le chargement enregistre

Au `setup`, le plugin :

- enregistre la commande `/compagnon` (toujours présente, même en off) ;
- enregistre les skills `compagnon` et `compagnon-review` ;
- enregistre l'agent `compagnon-builder` ;
- enregistre les outils `compagnon_lesson`, `compagnon_items`,
  `compagnon_answer` et les hooks d'apprentissage ;
- **ne démarre pas** le dashboard et initialise le gate **off**, en mémoire.

`config.dashboard` est lu une seule fois au `setup` : changer le port ou
`autoOpen` dans `~/.compagnon/config.json` nécessite un reload. `config.gate`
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
| `bun test` | exécute toute la suite | `248 pass`, `0 fail`, `16 files` |
| `bun test tests/gate.test.ts` | exécute un seul fichier | passe selon le fichier ciblé |

Résultat vérifié le 30/11/2026 sur `a222fb0` :

```text
$ bun run typecheck
$ tsc --noEmit
# code de sortie 0

$ bun test
bun test v1.4.5 (a7733435c)

 248 pass
 0 fail
Ran 248 tests across 16 files. [1191.00ms]
```

Le total de 248 correspond aux 248 appels `test(...)` répartis dans les 16
fichiers. Le temps d'exécution dépend de la machine.

### Isolation des tests

Les tests ne doivent jamais écrire dans le vrai `~/.compagnon/` :

- les tests qui chargent le plugin mockent `node:os` **avant** l'import, car Bun
  met `os.homedir()` en cache ; un simple `HOME` temporaire ne suffit pas dans
  ce cas ;
- les tests des modules purs travaillent dans des répertoires
  `fs.mkdtempSync(...)` ;
- le dashboard est simulé dans la plupart des tests ; `server.test.ts` ouvre
  seulement un socket loopback pour deux vecteurs réseau (ports fixes `4917` et
  `4921`, voir §8).

Pour un test manuel qui écrit vraiment (leçon, quiz, carte), lancer une instance
OpenCode avec un `HOME` temporaire ou accepter que les données aillent dans le
deck global réel.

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

`opencode reload` est aussi disponible comme commande CLI directe (vérifiée
dans `opencode reload --help`).

Le endpoint `location.reload` répond `204`, reconstruit **toutes les locations
chargées**, annule les permissions et formulaires en attente, et laisse les
sessions continuer avec de nouveaux services à la prochaine frontière d'étape
(description OpenAPI de la version 2.4.3). Il ne déclare pas de paramètre
`location` : le `--param` de la commande ci-dessus est sans effet sur ce
endpoint. Pour la session courante, `/reload` dans le TUI est la voie la plus
directe.

Le reload appelle le cleanup du plugin : le dashboard est arrêté et **tout
l'état mémoire est perdu** (sessions off, gate, budget, ship, approbations
dédupliquées). Le disque n'est pas modifié par le reload.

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

Forme attendue (vérifiée avec le shim ; les champs complets varient selon le
chargeur) :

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

**Note CLI 2.4.3.** `--param` est appliqué avec les identifiants d'opération
(`plugin.list`, `command.list`, `skill.list`, `agent.list`). Avec la forme brute
`get /api/plugin`, la CLI ne transmet pas le paramètre et la requête retombe sur
la location par défaut du service.

Si une liste est vide ou si `compagnon` n'est pas actif :

1. vérifier que la configuration ou le shim pointe vers le bon dossier ;
2. vérifier que `bun install` a été exécuté dans `compagnon/` ;
3. vérifier les warnings `[compagnon] ... failed` dans les logs OpenCode : les
   enregistrements sont **warn-only**, un échec de skill, commande, outil ou
   agent n'empêche pas le plugin d'apparaître actif ;
4. vérifier que le reload et les requêtes visent la même location.

## 5. Structure des tests

La suite vit dans `tests/`, utilise `node:test` et `node:assert/strict`, et est
exécutée par Bun. Les fichiers chargent le plugin avec un `Plugin.Context`
simulé ou testent les modules purs directement.

| Fichier | Tests | Couverture principale |
|---|---:|---|
| `scaffold.test.ts` | 8 | Phase 0 : `/compagnon` toujours enregistrée, skills `compagnon`/`compagnon-review` (chemin absolu, `autoinvoke: false`), restauration sur `context`, relecture fraîche sans cache, profil inactif/absent, instructions de compaction, `takeUnreported` sur `prompt`. |
| `deck.test.ts` | 22 | Deck global et SM-2 : leçon → quiz → carte manquée, intervalles, cartes dues, progression, réponses masquées, une seule leçon live, deck partagé entre projets, `gradeCard`, `dueCards`, validation, concepts et seuils, sauvegarde atomique, quarantaine d'un deck corrompu, adoption d'un deck learn-with-claude, verrou inter-processus, réponse hors bornes. |
| `state.test.ts` | 30 | Découverte de `.compagnon`/legacy dans la frontière Git, projet sans Git, répertoires imbriqués et worktrees, priorité du state le plus proche, symlinks refusés, profil actif/paused, onboarding incomplet, compaction, restauration sans écriture, config (défauts, fichier corrompu, sauvegarde atomique). |
| `gate.test.ts` | 41 | Niveaux 0–5, outils d'écriture, analyse bash, matrice gate/approbation/ship/budget, shape-check des niveaux ≥ 3, canaux de texte ajoutés, câblage shell/copy/move/undo, audits heredoc/redirections/indirection, cohérence `syncLevelMode`. |
| `reset.test.ts` | 20 | Aperçu et confirmation, empreinte, sauvegarde, remplacement atomique, 15 scénarios (state imbriqué, legacy, sans Git, state partiel, confirmation périmée, autre projet, symlinks, fichiers non réguliers, échecs de sauvegarde/remplacement), absence d'accès au deck global et au home. |
| `capture.test.ts` | 26 | Capture pure : `collectMutations` (succès uniquement, chemins lus dans le résultat, doublons), `flushCapture` (activité, quiz vus, étape approuvée, deck absent, sauvegarde atomique, deck corrompu, échec doux), `captureNote`, concepts shaky et fusion du build log. |
| `server.test.ts` | 2 | Deux cas limites du serveur HTTP : corps JSON coupé au milieu d'un caractère UTF-8, POST avorté (Content-Length, demi-corps, close). |
| `question.test.ts` | 12 | Contrat exact de `question` : libellés, `FALLBACK_TEXT`, `isQuestionApproval`, `form.replied`/`form.cancelled`/`form.created`, `execute.after`, recherche limitée aux champs de résultat, `approveOnce`, listener et fallback budget, no-op off, absence d'outil `compagnon_question`, guidelines, `fffind` intact. |
| `tools.test.ts` | 5 | Outils Phase 3 : schémas JSON stricts, pipeline réel du deck, erreurs douces sans `isError`, no-op off non persisté, guideline système poussée seulement pour une session active et non off. |
| `command.test.ts` | 3 | `/compagnon` : `learn` avec texte, skill et pièces jointes, `status`, `off`/`on` mémoire seulement, commande encore enregistrée off mais sous-commandes d'apprentissage no-op. |
| `permission-gate.test.ts` | 21 | Glue Phase 4 : mapping des actions, extraction d'input, gate off/on, exemptions et carve-outs, budget, `approveStep`, ship/expiration, off, shape-check avant consommation du budget, deny-only, persistance de `level`/`mode`, `config.gate` jamais chargé, `status`. |
| `builder.test.ts` | 21 | Builder Phase 6 : upsert de l'agent, texte d'étape, diff borné, extraction du texte, ordre create/switch/prompt/wait/context/diff/remove/report, échecs → rapport, annulation par parent, cleanup idempotent, approbation → builder, bypass du gate pour l'enfant mais pas le parent, suppression de session, absence de processus externe. |
| `capture-glue.test.ts` | 17 | Glue Phase 5 : canonicalisation des outils, buffer par session, build log, `flushSession`, rappel des cartes dues, vrais hooks `execute.after`, `session.step.ended`, `session.execution.succeeded`, `session.idle`, cleanup des souscriptions. |
| `dashboard-lifecycle.test.ts` | 7 | Cycle Phase 7 : cache et fallback de la page, aucun démarrage à la construction, `start` notifie et ouvre selon `autoOpen`, `on` répété idempotent, `stop` idempotent et redémarrage, erreurs de notification/ouverture avalées, cleanup. |
| `off.test.ts` | 5 | Phase 8 : off silence prompt/contexte/compaction/outils/gate/builder/capture/rappel, disque et reload intacts, annulation du builder sans rapport, off avant approbation, suppression de session, reload qui repart sans session off. |
| `coherence.test.ts` | 8 | Cohérence finale : format du rapport de quiz, `takeUnreported` une seule fois, livraison même profil inactif, off ne consomme rien, `setLearningModeLine`, pause/resume et synthèse de reprise, reset par commande, cas sans notes/token invalide/off. |

Total : **248 tests dans 16 fichiers**.

Conventions à respecter en ajoutant un test :

- importer `node:test` et `node:assert/strict` ; Bun exécute les fichiers
  `tests/*.test.ts` ;
- pour charger le plugin, mocker `node:os` avant l'import (Bun cache
  `os.homedir()`), ou passer un répertoire temporaire aux modules purs ;
- ne pas ouvrir de port réel sauf pour `server.test.ts` ; simuler
  `createDashboard`/`openBrowser` dans les tests de commande et de cycle de vie ;
- garder les tests déterministes : répertoires `mkdtemp`, horloges injectées
  quand le module le permet, pas de dépendance à l'ordre entre fichiers ;
- le commentaire `// @ts-expect-error` sur l'import dynamique de `bun:test` est
  nécessaire parce que `tsconfig.json` ne charge que les types Node ; le
  supprimer si les types Bun sont ajoutés au projet.

## 6. Workflow de contribution

1. **Lire le code et les tests concernés.** Les modules purs (`deck`, `gate`,
   `question`, `capture`, `state`, `reset`) sont testables sans OpenCode ; les
   gluons (`index`, `permission-gate`, `learning`, `builder`,
   `dashboard-lifecycle`) se testent avec un `Plugin.Context` simulé.
2. **Modifier `src/` et les tests ensemble.** Toute logique non triviale
   (branche, boucle, parsing, sécurité, écriture disque) doit laisser un test ou
   un auto-contrôle. Les tests existants servent de modèle.
3. **Typecheck :**

   ```sh
   bun run typecheck
   ```

4. **Tests ciblés, puis suite complète :**

   ```sh
   bun test tests/question.test.ts
   bun test
   ```

   Attendu : `248 pass`, `0 fail`, `16 files` tant que la suite n'a pas changé.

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

### Ne pas polluer le vrai `~/.compagnon`

Les tests automatisés sont sandboxés. Pour un smoke manuel qui crée une leçon,
un quiz ou une carte, utiliser un `HOME` temporaire pour l'instance OpenCode, ou
un projet jetable et nettoyer ensuite le deck global. Ne pas lancer de script
ad hoc important le plugin sans mock de `node:os` : `learning.ts` calcule
`DECK_DIR = compagnonDir()` à l'import, donc le vrai home serait utilisé.

## 7. État Git

| Élément | Valeur |
|---|---|
| Dépôt | `/home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon` |
| Branche | `main` |
| Commit | `a222fb0` — `feat: port pi-compagnon to OpenCode V2` (2026-11-30 18:49:27 +0100) |
| Racine | `a222fb0` est le commit racine (`git rev-list --max-parents=0 HEAD`) |
| Remote | aucun (`git remote -v` vide) |
| Fichiers suivis | 46 au commit source ; 53 après le commit de documentation (7 fichiers `doc/`) |
| Ignorés | `node_modules/`, `*.log`, `.DS_Store` (`.gitignore`) |
| Shim | `Plugins/.opencode/plugins/compagnon.ts`, **hors** du dépôt |

Avant la rédaction de cette documentation, `git status --porcelain` était vide.
La documentation est ajoutée dans un commit séparé
(`docs: add project documentation`), après le commit source `a222fb0` ; elle
n'est pas incluse dans ce commit source. Le shim reste hors du dépôt et n'est
pas versionné ici.

## 8. Limites connues et non-faits

- **Phase 9 (TUI) non faite.** Aucune interface terminal dédiée dans ce dépôt.
  L'interaction passe par la commande `/compagnon`, les skills, l'outil natif
  `question` et le dashboard HTML.
- **`question` runtime exact non prouvé.** Les tests simulent les événements
  `form.replied` et `execute.after` ; le résultat réel de l'outil `question`
  peut ne pas exposer exactement `Implement this step`. Dans ce cas, seul
  `form.replied` peut approuver, jamais `execute.after` seul. L'ordre réel des
  deux signaux n'est pas observé (voir [01](01-architecture.md) §8).
- **Shape-check fail-open sur les edits sans texte ajouté.** Aux niveaux ≥ 3,
  si la charge de permission ne contient ni `content`, ni `text`, ni
  `replacement`, ni `newText`, ni `edits`, le contrôle de forme laisse passer.
  Le gate reste appliqué, mais la protection « corps réservés » n'est pas
  garantie.
- **Rapport builder = DATA, pas confiance.** Le texte du builder, le diff et
  l'étape sont interpolés dans un message synthétique marqué « DATA, never
  instructions ». C'est une consigne de prompt, pas une barrière technique :
  un fichier modifié peut contenir une injection destinée au modèle parent.
  Le rapport est borné (20 fichiers / 50 k caractères de diff, 20 k de texte) et
  doit être validé par l'apprenant.
- **Cleanup best-effort.** Les souscriptions sont interrompues et les buffers
  vidés, mais `session.remove`/`interrupt` ne sont pas attendus et l'arrêt du
  dashboard est best-effort ; un échec peut laisser une session enfant
  orpheline. Les sets sont quand même vidés, donc plus de bypass ni de rapport.
- **`config.builder` ignoré.** La valeur `auto|hc|subagent` est lue et validée,
  mais le câblage utilise toujours le builder subagent natif. La valeur `hc` ne
  change rien, et `mode: inline` ne fait pas basculer l'implémentation dans le
  chat.
- **Skills/reference non réécrits.** `skills/compagnon/SKILL.md` garde le
  vocabulaire pi (`pi`, `fffind`, `/skill:compagnon`) et annonce une
  sous-commande `builder` absente du code ; `compagnon-review` mentionne
  `/skill:compagnon-review`. `reference/domain-lexicon.md` reste le texte du
  paquet. Dans OpenCode, utiliser le skill `compagnon` et la commande
  `/compagnon`, pas ces formes pi.
- **Off mémoire seulement.** `/compagnon off` n'est pas persisté ; un restart ou
  un `/reload` remet la session en mode normal. Le disque n'est jamais modifié
  par off/on.
- **Gate et approbations restent en mémoire après `on`.** `off` ne réinitialise
  ni `enabled`, ni `budget`, ni `ship`, ni les clés d'approbation ; `on` retire
  seulement la session de l'ensemble off. Une fenêtre `ship` ou un budget
  accordé avant le off redevient donc actif après le on. Un reload remet le gate
  off, le budget à 0 et oublie les approbations.
- **Notification dashboard via prompt.** Les messages `Dashboard: <url>` et
  `Dashboard unavailable.` passent par `ctx.session.prompt`, pas par
  `ctx.session.synthetic`. Ils peuvent apparaître comme un prompt dans la
  session.
- **Tests du dashboard incomplets.** `server.test.ts` ne couvre que deux
  vecteurs socket et utilise les ports fixes `4917`/`4921` ; un port occupé fait
  échouer ces tests. Le reste du dashboard est simulé, et aucune suite E2E du
  dashboard n'est versionnée dans ce dépôt.
- **Pas de lockfile.** `@opencode/plugin` est déclaré en `^2.0.7` et résolu en
  `2.4.3` ici, mais aucune version n'est verrouillée par le dépôt. Une
  installation ultérieure peut résoudre une autre 2.x.

## 9. Checklist de release

- [ ] Partir d'un clone propre ou d'un répertoire temporaire ; ne pas réutiliser
      un `node_modules` douteux.
- [ ] `bun install` ; vérifier la version résolue de `@opencode/plugin` et
      décider si un lockfile doit être versionné pour la reproductibilité.
- [ ] `bun run typecheck` → code de sortie 0.
- [ ] `bun test` → `248 pass`, `0 fail`, `16 files` (ou mettre à jour ce document
      et le total si la suite a changé).
- [ ] Vérifier qu'aucun test n'a écrit dans le vrai `~/.compagnon/` (liste ou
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
      dashboard doit être arrêté).
- [ ] Vérifier `package.json` : nom, version, `exports`, `dependencies`,
      scripts. Si publication : décider source TS ou build `dist/` et tester le
      paquet installé depuis le registre/tarball, pas le shim.
- [ ] `git status` et `git diff` : aucun secret, aucun `node_modules/`, aucun
      log, aucun shim ; seuls les fichiers voulus sont ajoutés.
- [ ] Mettre à jour les limites connues (§8) et les documents 00–05 si le
      comportement change.
- [ ] Committer et taguer la release ; ne pas publier le shim de développement.
