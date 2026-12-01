# 01 — Architecture de compagnon

> Document d'architecture du package `opencode-compagnon`. Il décrit le rôle des modules, l'ordre réel de `setup(ctx)`, les flux de données et les invariants structurants. Les détails des commandes, de l'état, du gate et des tests sont renvoyés aux documents 02 à 06.

Sources lues : `package.json`, tous les fichiers `src/*.ts`, `tests/*.test.ts` et les types installés de `@opencode/plugin` (version 2.4.3). Le code de la branche `fix/review-findings` fait foi.

## 1. Vue d'ensemble

`compagnon` est un **plugin OpenCode V2 côté serveur**, chargé dans le processus OpenCode. Ce n'est pas une application graphique et ce n'est pas un package multi-cibles.

- `package.json` n'expose qu'une seule entrée : `"."` → `./src/index.ts`.
- Le package n'expose pas `./tui`, `./rpc` ni `./gui`, et ne dépend d'aucun paquet d'interface. La seule surface réseau est le dashboard HTTP loopback, démarré automatiquement à la première leçon ou par `/compagnon dashboard on` ; le navigateur ne s'ouvre que sur `/compagnon dashboard open`.
- Le plugin n'accède jamais à `ctx.ui` ; les notifications de commande passent par `ctx.session.prompt`, et les messages synthétiques par `ctx.session.synthetic` dans trois cas limités : rappel de cartes dues, rapport du builder, ré-invitation après `/compagnon resume`.
- Le code est chargé par `Plugin.define({ id: "compagnon", setup })` ; `setup` enregistre des transformations, des hooks, des outils et des abonnements d'événements, puis retourne une fonction de nettoyage.

Deux zones de disque sont utilisées, et une seule est propre au projet :

| Zone | Contenu | Propriétaire |
|---|---|---|
| `<projet>/.compagnon/` (ou legacy `.sensible-vibes/`) | `profile.md`, `progress.md`, `project-map.md`, sauvegardes de reset | notes de l'apprenant, découvertes par `state.ts` |
| `~/.compagnon/opencode/` | `config.json`, `deck.json`, `concepts.json` | état global du package (`config.ts`, `deck.ts`) |

## 2. Tableau des modules

Convention : **cœur** = aucun import runtime de `@opencode/plugin` (plusieurs écrivent des fichiers) ; **glue interne** = orchestration sans OpenCode ; **glue OpenCode** = reçoit `ctx` ou les types OpenCode.

| Module | Rôle | Nature |
|---|---|---|
| `index.ts` | Point d'entrée `Plugin.define` ; config, états mémoire, skills, agent, commande, permission, outils, hooks, événements, cleanup. | glue OpenCode |
| `state.ts` | Découverte du répertoire d'état dans la frontière Git, profil actif, décision en attente ; ne throw jamais. | cœur |
| `restore.ts` | Message de restauration (pointeurs, jamais d'extraits) + ligne bornée des concepts `shaky`. | cœur |
| `question.ts` | Contrat du checkpoint : prédicats `Implement this step`, clés de déduplication, contrôleur mémoire par session, suivi des formulaires `question`. | cœur |
| `learning.ts` | Trois outils `compagnon_*` via `ctx.tool.transform` ; corps no-op quand la session est off ou builder. | glue OpenCode |
| `permission-gate.ts` | Traduit une `PermissionEvaluation` en action/entrées du gate, inspecte **toutes** les ressources, exécute shape-check puis `decide()`. Deny-only. | cœur / adaptateur |
| `gate.ts` | Cœur mécanique : budget, `ship`, exemptions de chemins, analyse bash, `decide()`. Fail-open sur erreur interne, deny explicite sur entrée dangereuse. | cœur |
| `capture.ts` | Mutations d'un tour → activité, quiz vus, étape approuvée ; note de build ; fusion `## Build log`. | cœur |
| `capture-glue.ts` | Buffer de mutations par session, flush de tour, extraction des quiz présentés, rappel des cartes dues. | glue interne |
| `build-log.ts` | Ajout de la ligne mécanique sous `## Build log`, écriture atomique, refus des symlinks/fichiers invalides. | cœur (I/O) |
| `builder.ts` | Agent `compagnon-builder`, session enfant, modèle configuré ou hérité, diff borné depuis une baseline, rapport DATA, annulation. | glue OpenCode |
| `worktree.ts` | Mode worktree du builder : `ctx.worktree.create` au `HEAD`, miroir du tree sale, commit baseline, patch appliqué au main, suppression forcée. | glue OpenCode |
| `model.ts` | Parse/format `provider/model[#variant]` ; aucune I/O. | cœur |
| `dashboard-server.ts` | Serveur HTTP loopback et API JSON ; réutilisation par BUILD, verrou de démarrage, CSP. | cœur (serveur I/O) |
| `dashboard-lifecycle.ts` | Auto-start silencieux, `on/off/open`, page cachée, notification. | glue interne |
| `deck.ts` | Deck global SM-2 : leçons, cartes, quiz, activité, réponses non rapportées, concepts, verrou inter-processus. | cœur |
| `dial.ts` | Niveaux 0–5, cohérence niveau 0 ⇔ mode off, shape-check des corps au niveau ≥ 3. | cœur |
| `config.ts` | Charge, normalise et sauvegarde atomiquement `~/.compagnon/opencode/config.json`. | cœur |
| `profile.ts` | Écrit ou remplace la ligne `Learning mode: active/paused`. | cœur |
| `reset.ts` | Aperçu sans écriture, empreinte SHA-256, sauvegarde puis remplacement atomique des trois notes. | cœur |

`index.ts` est le seul module qui connaît à la fois OpenCode et tous les autres modules. Les modules cœur restent chargeables et testables sans le runtime OpenCode.

## 3. Cycle `setup(ctx)`

`setup(ctx)` est asynchrone. Les blocs d'enregistrement sont entourés d'un `try/catch` et **avertissent seulement** (`console.warn`) : une erreur d'enregistrement n'empêche pas le plugin de se charger. Les corps de hooks sont protégés individuellement.

Ordre réel des enregistrements dans `src/index.ts` :

| # | Section | Ce qui est créé / enregistré |
|---|---|---|
| 1 | Config + gate | `loadConfig()` (repli sur `defaultConfig()`), `gateStates = new Map<string, GateState>()`, `gateFor(sid)` qui crée un état **off** par session. Le gate n'est jamais lu depuis `config.gate`. |
| 2 | Dashboard | `createDashboardLifecycle(...)` : le serveur est construit, aucun `listen` au setup ; la page est lue une fois et mise en cache. Le premier `compagnon_lesson create` le démarre silencieusement. |
| 3 | Approbation | `createQuestionApproval(isOff, gateFor)` ; `formAbort` ; `questionForms` (Map form id → session/tool/question). |
| 4 | Builder | `createBuilder({ session, vcs, cwd, isOff, resolveModel })`, `lastQuestions`, listener `approval.onApproval(...)` → `builder.run(sid, step)` si la session n'est ni off ni builder. |
| 5 | Buffers | `phase5Abort`, `phase6Abort`, `turnBuffer`, `dueReminder`. Tout est en mémoire. |
| 6 | Skills | `ctx.skill.transform` ajoute `compagnon` et `compagnon-review` (`autoinvoke: false`) ; `QUESTION_SKILL_GUIDELINES` est ajouté à la description et au contenu de `compagnon`. |
| 7 | Agent builder | `ctx.agent.transform` (si disponible) appelle `registerBuilderAgent` : upsert `compagnon-builder`, mode `subagent`, prompt, `subagent/* = deny`. |
| 8 | Commande | `ctx.command.transform` enregistre `/compagnon` toujours, avec `learn`, `gate`, `ship`, `level`, `mode`, `model`, `worktree`, `status`, `dashboard on\|off\|open`, `pause`, `resume`, `reset`, `off`, `on`. |
| 9 | Permission | `ctx.permission.hook("evaluate", ...)` appelle `gatePermissionReason(gateFor(event.sessionID), event, ...)` et ne pose `deny` que sur raison explicite. |
| 10 | Outils | `registerLearningTools(ctx.tool, isOff, ctx.location.directory, builder.isBuilderSession, ensureDashboard)`. |
| 11 | Hooks session | `ctx.session.hook("context", ...)` (rapport dashboard + restauration + consignes), puis `ctx.session.hook("compaction", ...)`. Pas de hook `prompt`. |
| 12 | `execute.after` | **Deux hooks distincts** : approbation `question`, puis capture des résultats d'outils complétés. |
| 13 | Événements | `form.created`/`form.replied`/`form.cancelled` ; `session.step.ended`/`session.execution.succeeded` ; `session.idle` ; `session.deleted`. Chaque flux est consommé en boucle asynchrone avec un `AbortSignal`. |
| 14 | Cleanup | Abandon des trois `AbortController`, clear des maps/buffers/sets, `builder.cleanup()`, `dashboard.cleanup()`, `approval.clear()`. |

Points d'ordre importants :

- L'approbation et la permission partagent le **même** accesseur `gateFor(sid)` : une approbation dans la session A ne crédite jamais la session B.
- Le listener d'approbation est branché avant la commande et les hooks ; en production il est toujours présent. C'est lui qui oriente une approbation vers le builder au lieu de consommer le budget du parent.
- `session.step.ended` et `session.idle` partagent `phase5Abort` ; les suppressions de session utilisent `phase6Abort`.
- Les erreurs d'enregistrement sont des avertissements, pas des exceptions remontées à OpenCode.

## 4. Flux de données

### 4.1 Contexte : rapport dashboard → restauration → consignes

`ctx.session.hook("context")` s'exécute à chaque contexte de session :

1. retourne si la session est off ou si c'est une session builder ;
2. appelle `takeUnreported(compagnonDir())` et pousse `formatQuizReport(rows)` dans `event.system` s'il y a des lignes — **dans le même appel**, avant le retour anticipé du profil inactif. Il n'y a plus de map `pendingQuizReports` ni de hook `prompt` ;
3. découvre l'état **à chaque appel** (`discoverStateDir`, sans cache) ;
4. s'arrête si aucun état ou si le profil n'est pas actif (le rapport éventuel a déjà été poussé) ;
5. lit `readShakyConcepts(compagnonDir())` (deck global, fail-open) et pousse `buildRestoreMessage(stateDir, SKILL_DIR, shaky)` — pointeurs uniquement ;
6. pousse `QUESTION_SYSTEM` puis `LEARNING_TOOLS_SYSTEM`.

Le résultat est donc : **rapport dashboard éventuel → restauration → consignes `question` → consignes outils**. Le rapport est indépendant du profil ; la restauration et les consignes ne sont ajoutées que si le profil est actif.

`ctx.session.hook("compaction")` pousse `COMPACT_INSTRUCTIONS`, rien de plus : la restauration est réappliquée par le `context` suivant.

### 4.2 Résultat d'outil → capture → deck / progression / concepts

1. Le hook `execute.after` de capture ignore off et builder, exige `status === "completed"`, puis appelle `turnBuffer.record(sessionID, canonicalCaptureTool(event.tool), status, event.result)`.
2. `canonicalCaptureTool` ramène `patch` à `edit` ; `collectMutations` ne retient que `write`, `edit`, `replace`, `replace_match`, `insert`, `copy`, `move`. Le buffer est mémoire seule, dédupliqué par couple outil + chemin.
3. À `session.step.ended` ou `session.execution.succeeded` :
   - sur `step.ended`, le code demande `ctx.session.context({ sessionID })` et extrait les identifiants `quiz_[a-z0-9]+` du message assistant (best-effort, borné) ;
   - `flushSession` draine le buffer. Si le buffer est vide, qu'aucun quiz n'a été présenté et qu'aucune étape n'a été validée, c'est un no-op complet : pas de réécriture du deck.
4. `flushCapture` (`capture.ts`), sous verrou de deck : activité `mutation`, `seen: true` pour les quiz présentés, `stepApprovedAt` sur la leçon live la plus récente, sauvegarde **seulement si quelque chose a changé**.
5. Après un flush réussi : consommation du drapeau de tour de la session (`consumeStep` dans le câblage), `writeConcepts(dir)`, puis `captureNote(...)` et `appendBuildLog(...)` si un répertoire d'état est trouvé. **Si la sauvegarde du deck échoue, les mutations sont remises dans le buffer** et le drapeau n'est pas consommé : le prochain flush réessaie.

Le flux est donc : **outil complété → buffer → flush de tour → deck.json + concepts.json + progress.md**. Aucun LLM n'intervient.

### 4.3 `session.idle` → flush résiduel + rappel de cartes dues

À `session.idle`, hors off et hors builder :

1. `flushSession` est appelé une dernière fois avec `presentedQuizIds: []` pour ne pas perdre un buffer résiduel ;
2. `dueReminder(sessionID, ...)` vérifie : mode différent de `off`, session non déjà rappelée, au moins une carte due. Il envoie **un seul** `ctx.session.synthetic({ text: "N card(s) due...", description: "compagnon-due-reminder", resume: false })` ;
3. la session n'est marquée « rappelée » qu'après un appel synthetic réussi. Un échec est avalé et pourra être retenté à un prochain idle.

### 4.4 Approbation → builder

Deux preuves indépendantes peuvent déclencher une approbation :

- `execute.after` sur l'outil natif `question` : `status === "completed"`, un `event.result` réel et une valeur exacte `Implement this step` dans les canaux autorisés (`output` avec `answers` natif, `content`, `metadata`, ou `result` string) ;
- `form.replied` : formulaire suivi depuis `form.created`, `data.answer` contient exactement `Implement this step`, et l'id du formulaire appartient à la même session.

`form.created` ne sert qu'à identifier le formulaire `question` (`data.form.id`, `metadata.kind === "question"`, `metadata.tool.id` optionnel) ; il n'approuve jamais. `form.cancelled` retire le suivi mais ne révoque pas une approbation déjà accordée.

Déduplication :

- `form.created` mémorise `tool.id` s'il est présent ;
- `form.replied` utilise `question:<tool.id>` quand il est connu, sinon `form:<form.id>` ;
- `execute.after` utilise `question:<call.id>`.

Quand `form.created` porte le même `tool.id` que le CallID de `execute.after`, les deux canaux partagent donc **une seule clé** : le second signal constate `stepApproved(sid)` et consomme la clé sans relancer le builder. Sans `tool.id`, les deux clés restent distinctes ; le garde `activeBuilders` empêche deux runs simultanés, pas un second run après la fin du premier.

`approveImplementationCheckpoint(sid, step)` :

- marque l'étape approuvée pour le tour et la session ;
- notifie les listeners s'il y en a ;
- **sans listener**, appelle `approveStep(gateFor(sid))` et donne un budget de `MUTATION_BUDGET = 10` au parent ;
- **avec listener** — le cas normal — ne touche pas au budget du parent : il lance `builder.run(sid, step)`. Le budget du parent reste à 0 et le gate reste armé ; c'est le builder qui écrit.

Le builder crée une session enfant avec `parentID`, l'agent `compagnon-builder`, le modèle configuré (`builderModel`) ou celui du parent, et `location.directory = cwd`, bascule explicitement agent/modèle, lit une **baseline** du working tree, envoie l'étape, attend, lit le contexte de l'enfant, relit le diff, ne garde que les fichiers dont la signature a changé depuis la baseline, retire l'enfant puis publie un rapport `session.synthetic` sur le parent. Le rapport est **DATA, jamais instructions**. En cas d'échec, le rapport demande de re-présenter le checkpoint ; en cas d'annulation (`off`), aucun rapport n'est publié.

Avec `builderWorktree` en `auto` (profil actif) ou `on` (`/compagnon worktree auto|on`), le run est encapsulé dans un worktree Git jetable : `ctx.worktree.create` au `HEAD` courant (API project-scoped : `projectID`, `from: <git root>` résolu par `git rev-parse --show-toplevel`, `branch: "HEAD"`), miroir du tree sale (changements suivis via `git diff HEAD --binary` + fichiers untracked), commit baseline temporaire, session enfant avec `location.directory = <worktree>` — le builder n'écrit jamais dans le main. Après succès, le plugin calcule le patch depuis la baseline, l'applique au main (`git -C <git root> apply --binary`), puis supprime le worktree (`ctx.worktree.remove({ projectID, directory, force: true })`). L'apply précède toujours la suppression ; un échec d'apply conserve worktree et patch, sans perte de code (détail : [04](04-gate-builder-security.md) §8.8).

### 4.5 Permission → gate par session

`ctx.permission.hook("evaluate")` appelle `gatePermissionReason(gateFor(event.sessionID), event, { cwd, pkgDir, now, level, isOff, isBuilderSession })`. L'ordre est :

1. événement déjà `deny` → `null` (aucun budget consommé) ;
2. session off → `null` ;
3. session builder → `null` (bypass) ;
4. gate de la session désactivé → `null` ;
5. action non mappée vers un outil gaté → `null` (fail-open), sauf action inconnue portant une ressource path-like → traitée comme `edit` ;
6. shape-check de niveau (niveau ≥ 3) → raison éventuelle ;
7. gate sur **toutes** les ressources : chaque commande shell est analysée, chaque chemin d'édition est vérifié ; une seule décision `decide` par événement, donc au plus un point de budget.

Le hook ne fait jamais `event.effect = "allow"` : il laisse l'effet existant intact et ne pose `deny` que sur une raison explicite. Une commande shell non inspectable (aucune chaîne) est refusée explicitement, pas laissée passer.

### 4.6 Filtre de location

Les événements `form.*`, `session.step.ended`, `session.execution.succeeded`, `session.idle` et `session.deleted` portent une `location.directory`. `sameLocation(event)` compare `path.resolve(event.location.directory)` à `path.resolve(ctx.location.directory)` ; une location absente est acceptée (compatibilité), une location malformée est refusée. Un événement d'un autre projet ne peut donc ni flusher, ni rappeler, ni approuver, ni nettoyer l'état de cette session.

### 4.7 Diagramme des flux

```text
                         OpenCode host
  session.hook("context") ──► takeUnreported(~/.compagnon/opencode)
         │                         │ lignes non rapportées
         │                         ▼
         │                    formatQuizReport → event.system
         ├─ discoverStateDir(projet) ──► profil actif ?
         ├─ readShakyConcepts(~/.compagnon/opencode)
         ├─ buildRestoreMessage(...)  (pointeurs seulement)
         └─ push: rapport + restore + QUESTION_SYSTEM + LEARNING_TOOLS_SYSTEM

  résultat d'outil ──► execute.after
                         ├─ question exacte ──► approval ──► builder (enfant, cwd ou worktree)
                         └─ completed ──► turnBuffer (mémoire)

  builderWorktree on ──► ctx.worktree.create(projectID, from, HEAD) ──► miroir (diff HEAD --binary + untracked)
        └─► commit baseline ──► enfant dans le worktree
        └─► patch baseline..working ──► git -C <git root> apply --binary
        └─► ctx.worktree.remove(projectID, force)   (apply d'abord, suppression ensuite ;
              échec d'apply → worktree + patch conservés)

  form.created ──► questionForms ; form.replied exact ──► approval (clé unifiée)
  session.step.ended / session.execution.succeeded
        └─► flushSession
              ├─ extractPresentedQuizIds (step.ended)
              ├─ flushCapture ──► deck.json (activité, quiz vus, étape)
              ├─ writeConcepts ──► concepts.json
              └─ captureNote ──► progress.md (## Build log)

  session.idle ──► flush résiduel + dueReminder ──► session.synthetic
  session.deleted ──► purge session (off, buffer, gate, approval, forms, builder)

  permission.evaluate ──► permission-gate ──► gate.decide (état de la session)
        └─► deny uniquement (jamais allow)

  compagnon_lesson create ──► dashboard-lifecycle ──► serveur 127.0.0.1 (silencieux)
  /compagnon dashboard open ──► openBrowser(url)
  /compagnon dashboard on|off|open ──► start/stop serveur, open navigateur
```

## 5. Mapping pi → OpenCode réellement utilisé

| Hook pi (concept) | Équivalent OpenCode utilisé | Usage réel |
|---|---|---|
| `session_start` | `Plugin.setup(ctx)` + `ctx.session.hook("context")` | `setup` initialise ; la restauration est refaite à chaque `context`, pas seulement au démarrage. |
| `before_agent_start` | `ctx.session.hook("context")` | `takeUnreported`, restauration et consignes. Pas de hook `prompt`. |
| `tool_call` | `ctx.permission.hook("evaluate")` | Gate **avant exécution**, deny-only. |
| `tool_result` | `ctx.tool.hook("execute.after")` | Deux hooks : approbation `question` puis capture des mutations. |
| `turn_end` | `session.step.ended` / `session.execution.succeeded` | Flush du buffer, deck, concepts et build log. |
| `agent_settled` | événement `session.idle` | Flush résiduel et rappel de cartes dues. |
| `session_shutdown` | fonction `Cleanup` retournée par `setup` | Abandon des abonnements, purge des maps/buffers, arrêt du builder et du dashboard. |
| `pi.sendMessage` | `ctx.session.synthetic` | Rappel de cartes dues, rapport builder, ré-invitation après `resume`. |
| `pi.appendEntry` | — | Non utilisé. |
| `ctx.ui` | — | Non utilisé ; `tests/command.test.ts` vérifie que le getter n'est jamais accédé. |
| compactage | `ctx.session.hook("compaction")` | Ajoute `COMPACT_INSTRUCTIONS` ; le `context` suivant restaure. |

## 6. Invariants d'architecture

### 6.1 Le gate vit en mémoire, par session

- `gateStates` est une `Map<string, GateState>` créée au setup ; `gateFor(sid)` crée à la demande un état `createGateState(false)`.
- `enabled`, `budget`, `shipUntil` et `shipReason` ne sont jamais initialisés depuis `config.gate` ni sauvegardés. Un redémarrage perd gate on/off, budget et ship.
- `/compagnon off` et `session.deleted` suppriment l'état de cette session ; une session B n'hérite jamais du gate de A.
- Nuance : `saveConfig(config)` réécrit le fichier complet lors d'un changement de `level`/`mode`, donc le champ inerte `config.gate` peut être recopié dans le fichier ; il n'alimente jamais `gateStates`.

### 6.2 Deny-only

- Le hook `permission.evaluate` ne pose jamais `allow`.
- Une action inconnue, une entrée malformée ou une erreur interne donnent `null` (fail-open), pas un deny.
- `decide()` ne renvoie `{ block: true }` que sur décision explicite ; ses erreurs internes donnent `{ block: false }`.
- Une commande shell sans commande inspectable est une exception volontaire : deny explicite (`SHELL_UNINSPECTABLE`), jamais un allow silencieux.
- Le shape-check de niveau peut produire un deny, mais il passe avant le budget et ne consomme rien.

### 6.3 Off est mémoire seul et total

- `offSessions` est un `Set<string>` local au setup, sans persistance.
- `/compagnon off` : ajoute la session au Set ; vide le buffer ; supprime la dernière question, l'état de gate de la session, les approvals et les formulaires suivis ; annule un builder actif sans rapport.
- En off, les hooks d'apprentissage, les outils, la permission et le builder sont neutralisés. Restent disponibles : `status`, `dashboard on|off|open`, `on`, et la commande vide.
- Off ne modifie ni `.compagnon/` ni `~/.compagnon/opencode/` ; il n'arrête pas un dashboard déjà démarré.
- Le cleanup vide `offSessions`.

### 6.4 « Learning never blocks »

- Chaque hook et abonnement enveloppe son corps dans un `try/catch` ; une erreur est avalée et la session continue.
- Les erreurs d'enregistrement sont des `console.warn`.
- `state.ts`, `restore.ts`, `permission-gate.ts`, `capture.ts` et `capture-glue.ts` sont fail-open : discovery, restauration, décisions et capture ne doivent jamais empêcher de coder.
- Les chemins qui doivent signaler une erreur (outils, commande `reset`, sauvegarde de config) renvoient un texte ou restaurent l'ancienne valeur.
- Le build log est best-effort : `appendBuildLog` avale ses erreurs et refuse les symlinks ; un échec n'annule pas le flush du deck déjà effectué.

### 6.5 Un seul état de gate par session

`gateFor(sid)` est l'unique accesseur :

- `createQuestionApproval(isOff, gateFor)` l'utilise pour le fallback `approveStep` et pour les flags de session ;
- le hook `permission.evaluate` l'utilise pour `decide` ;
- la commande `gate`/`ship`/`status` l'utilise pour la session courante.

Il n'y a ni copie ni cache. Une approbation et une décision de permission dans la même session voient le même budget et le même ship.

### 6.6 Bypass du builder

- `builder.isBuilderSession(sid)` est vérifié en tête de chaque hook d'apprentissage, des abonnements et de `permission-gate.ts`.
- Une session builder ne déclenche ni capture, ni restauration, ni rappel ; le gate de permission l'ignore.
- Le builder est un enfant `compagnon-builder` avec `builderModel` s'il est configuré, sinon le modèle du parent ; l'agent est configuré avec `subagent/* = deny`.
- En production, le listener d'approbation est toujours présent : le parent ne reçoit pas de budget de 10, il reste à 0. Le fallback `approveStep` n'existe que pour les appelants sans listener (tests, usage direct du contrôleur).
- L'enfant est retiré dans le `finally` du run ; une suppression de session parent ou enfant nettoie les maps correspondantes.
- En mode worktree, l'enfant travaille dans un worktree jetable : le main n'est modifié que par le patch appliqué par le plugin, et le prompt du builder doit être autonome (`.compagnon/` peut être absent du worktree — [04](04-gate-builder-security.md) §8.8).

### 6.7 Disque : périmètres séparés

- Le gate, l'approbation et le mode off n'écrivent rien.
- Les notes du projet ne sont écrites que par `profile.ts` (pause/resume), `build-log.ts` (ligne mécanique) et `reset.ts` (après sauvegarde). Le modèle peut bien sûr écrire ces notes via ses outils.
- `~/.compagnon/opencode/` est écrit par `config.ts` (level/mode), `deck.ts` (deck, concepts) et le dashboard (réponses, via `deck.ts`).
- `reset.ts` ne touche que `profile.md`, `progress.md`, `project-map.md` et le répertoire de sauvegarde ; il ne touche ni au deck global ni aux autres projets.

## 7. Points non vérifiés

Ces points ne sont pas prouvés par la seule lecture du code et des types ; ils restent marqués comme non vérifiés.

- **Ordre et déduplication des signaux d'approbation** : `form.replied` et `execute.after` peuvent arriver dans un ordre non garanti. Quand `form.created` porte `tool.id`, la clé est unifiée et le second signal est absorbé ; sans `tool.id`, deux clés distinctes subsistent. L'ordre réel et le comportement de l'hôte quand les deux signaux arrivent ne sont pas observés de bout en bout.
- **Livraison de `session.idle`** : le code suppose qu'un idle suit un tour pour le flush résiduel et le rappel. Les types déclarent l'événement, mais sa fréquence réelle selon les hôtes n'est pas vérifiée.
- **Corrélation `assistantMessageID`** : `extractPresentedQuizIds` ne scanne que les messages dont l'`id` correspond, et retourne `[]` si aucun ne correspond. La forme réelle des messages renvoyés par `ctx.session.context` n'a pas été observée en runtime.
- **`ctx.session.synthetic` avec `resume: false`** : typé mais non observé ici.
- **`permission.hook("evaluate")`** : le contrat de type est vérifié, mais le fait que l'hôte appelle bien ce hook pour chaque action mutante n'a pas été observé de bout en bout.
- **Cycle de vie `setup`/cleanup** : l'adaptateur `@opencode/plugin` traite le cleanup comme une ressource de scope ; le moment exact dans l'hôte n'a pas été observé.
- **Résolution de dépendance** : `package.json` déclare `@opencode/plugin ^2.0.7` ; l'installation constatée est `2.4.3` et aucun lockfile n'est versionné. La reproductibilité exacte n'est pas garantie par le dépôt.
- **`ctx.worktree.create/remove`** : le mode worktree du builder s'appuie sur le contrat de l'hôte (création `branch: "HEAD"`, suppression `force: true`, contenu exact d'un worktree frais). Ce contrat n'est pas observé de bout en bout ici ; le cycle visé est documenté dans [04](04-gate-builder-security.md) §8.8.
- **Dashboard** : le démarrage réel, l'ouverture du navigateur et les appels API sont couverts par les tests serveur/lifecycle, mais aucune suite E2E avec un vrai navigateur n'est versionnée.

Les points corrigés par la review (upsert de l'agent builder, gate global, `form.created`, `takeUnreported`, location, concurrence du dashboard) sont décrits dans [06-review-fixes.md](06-review-fixes.md) et ne figurent plus comme « non vérifiés ».
