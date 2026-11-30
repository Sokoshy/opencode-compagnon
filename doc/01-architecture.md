# 01 — Architecture de compagnon

> Document d'architecture du package `opencode-compagnon`. Il décrit le rôle des
> modules, l'ordre réel de `setup(ctx)`, les flux de données et les invariants
> structurants. Les détails des commandes, de l'état, du gate et des tests sont
> renvoyés aux documents 02 à 05.

Sources lues pour ce document : `package.json`, `src/index.ts`, tous les
fichiers `src/*.ts`, `tests/scaffold.test.ts`, `tests/command.test.ts`, et les
types installés de `@opencode/plugin` (version 2.4.3) / `@opencode/schema`.

## 1. Vue d'ensemble

`compagnon` est un **plugin OpenCode V2 côté serveur**, chargé dans le processus
OpenCode. Ce n'est pas une application graphique et ce n'est pas un package
multi-cibles.

- `package.json` n'expose qu'une seule entrée : `"."` → `./src/index.ts`.
- Le package **n'expose pas** `./tui`, `./rpc` ni `./gui`, et ne dépend d'aucun
  paquet d'interface. La seule surface réseau est le dashboard HTTP loopback,
  démarré uniquement par une commande explicite.
- Le plugin n'accède jamais à `ctx.ui` ; les notifications de commande passent
  par `ctx.session.prompt`, et les messages synthétiques par
  `ctx.session.synthetic` dans trois cas limités (voir §5).
- Le code est chargé par `Plugin.define({ id: "compagnon", setup })` ; `setup`
  enregistre des transformations, des hooks, des outils et des abonnements
  d'événements, puis retourne une fonction de nettoyage.

Deux zones de disque sont utilisées, et une seule est propre au projet :

| Zone | Contenu | Propriétaire |
|---|---|---|
| `<projet>/.compagnon/` (ou legacy `.sensible-vibes/`) | `profile.md`, `progress.md`, `project-map.md`, sauvegardes de reset | notes de l'apprenant, découvertes par `state.ts` |
| `~/.compagnon/` | `config.json`, `deck.json`, `concepts.json` | état global du package (`config.ts`, `deck.ts`) |

Le détail de la découverte, du format des notes et du dashboard est dans le
document 03.

## 2. Tableau des modules

Convention de lecture :

- **cœur** : aucun import runtime de `@opencode/plugin`. Cela ne veut pas dire
  « sans effet de bord » : plusieurs modules cœur écrivent des fichiers.
- **glue interne** : orchestration entre modules cœur, sans import OpenCode.
- **glue OpenCode** : reçoit `ctx` ou les types OpenCode et enregistre des
  hooks/outils.

| Module | Rôle | Nature | Dépendances principales |
|---|---|---|---|
| `index.ts` | Point d'entrée `Plugin.define` ; charge la config, crée l'état mémoire, enregistre skills, agent, commande, permission, outils, hooks et événements ; retourne le cleanup. | glue OpenCode | `@opencode/plugin`, tous les modules |
| `state.ts` | Découverte du répertoire d'état dans la frontière Git, détection d'un profil actif et d'une décision en attente ; ne throw jamais. | cœur | `node:fs`, `node:path` |
| `restore.ts` | Construit le message de restauration (pointeurs vers les notes, jamais d'extraits) et la ligne bornée des concepts `shaky` ; lecture fail-open de `concepts.json` ou du deck. | cœur | `node:fs`, `deck.ts`, `config.ts` |
| `question.ts` | Contrat d'approbation exacte du checkpoint : prédicats `Implement this step`, clés de déduplication, contrôleur mémoire `createQuestionApproval` partageant l'état du gate. | cœur | `gate.ts` |
| `learning.ts` | Enregistre les trois outils `compagnon_lesson`, `compagnon_items`, `compagnon_answer` via `ctx.tool.transform` ; corps no-op quand la session est off. | glue OpenCode | `@opencode/plugin` (type), `config.ts`, `deck.ts` |
| `permission-gate.ts` | Traduit une `PermissionEvaluation` OpenCode en nom d'outil et entrée compréhensibles par le gate ; exécute d'abord le shape-check de niveau, puis `decide()`. Ne renvoie qu'une raison de deny ou `null`. | cœur / adaptateur | `gate.ts`, `dial.ts` |
| `gate.ts` | Cœur mécanique du gate : budget de mutations, `ship`, exemptions de chemins, analyse des commandes bash, décision `block`/allow. Fail-open sur erreur interne. | cœur | `node:fs`, `node:os`, `node:path` |
| `capture.ts` | Transforme des résultats d'outils en mutations, flush du deck (activité, quiz vus, étape approuvée) et fusion de la ligne mécanique du build log. | cœur | `deck.ts` |
| `capture-glue.ts` | Buffer de mutations par session, flush de tour, extraction des quiz présentés, rapport des réponses dashboard et rappel de cartes dues. | glue interne | `capture.ts`, `config.ts`, `deck.ts`, `build-log.ts`, `state.ts` |
| `build-log.ts` | Ajoute la ligne mécanique sous `## Build log` de `progress.md`, sans suivre de symlink et sans créer le fichier. | cœur (I/O) | `node:fs`, `capture.ts` |
| `builder.ts` | Enregistre l'agent `compagnon-builder`, crée une session enfant, lui donne un prompt, attend, collecte le diff de travail, retire l'enfant et publie un rapport en DATA au parent. | glue OpenCode | `@opencode/plugin` (type) |
| `dashboard-server.ts` | Serveur HTTP loopback et API JSON du dashboard ; lecture/écriture du deck global, aucune dépendance externe. | cœur (serveur I/O) | `node:http`, `node:crypto`, `node:fs`, `node:path`, `node:child_process`, `config.ts`, `deck.ts` |
| `dashboard-lifecycle.ts` | Cycle de vie explicite `on/off` du dashboard : démarrage idempotent, page mise en cache, notification, ouverture navigateur conditionnelle. | glue interne | `node:fs`, `node:path`, `dashboard-server.ts` |
| `deck.ts` | Deck global SM-2 : leçons, cartes, quiz, activité, réponses non rapportées, progression, dérivation et écriture de `concepts.json`. | cœur | `node:crypto`, `node:fs`, `node:path`, `config.ts` |
| `dial.ts` | Table des niveaux 0–5, cohérence niveau 0 ⇔ mode off, shape-check des corps de fonctions au niveau ≥ 3. | cœur | aucune |
| `config.ts` | Charge, normalise et sauvegarde atomiquement `~/.compagnon/config.json` ; expose les valeurs par défaut. | cœur | `node:fs`, `node:os`, `node:path` |
| `profile.ts` | Écrit ou remplace la ligne `Learning mode: active/paused` dans `profile.md` (pause/resume). | cœur | `node:fs`, `build-log.ts` |
| `reset.ts` | Preview sans écriture, empreinte SHA-256, sauvegarde complète puis remplacement atomique des trois notes ; ne touche ni au deck global ni aux autres projets. | cœur | `node:crypto`, `node:fs`, `node:path`, `state.ts` |

`index.ts` est volontairement le seul module qui connaît à la fois OpenCode et
tous les autres modules. Les modules cœur restent chargeables et testables sans
le runtime OpenCode.

## 3. Cycle `setup(ctx)`

`Plugin.define` est appelé au chargement du plugin. `setup(ctx)` est asynchrone.
Les blocs d'enregistrement sont entourés d'un `try/catch` et **avertissent
seulement** en cas d'échec (`console.warn`) : une erreur d'enregistrement ne
doit pas empêcher le chargement du plugin. Les corps de hooks sont eux aussi
protégés individuellement.

Ordre réel des enregistrements dans `src/index.ts` :

| # | Section du fichier | Ce qui est créé / enregistré |
|---|---|---|
| 1 | Phase 4 : settings + gate mémoire (`index.ts:124-132`) | `offSessions` (Set mémoire), `loadConfig()` avec repli sur `defaultConfig()`, `gateState = createGateState(false)`. Le gate est **off** au démarrage. |
| 2 | Phase 7 : dashboard explicite (`index.ts:134-150`) | `createDashboardLifecycle(...)` : l'objet serveur est construit, mais aucun `listen` n'a lieu au setup. La page est lue une fois et mise en cache. |
| 3 | Phase 2 : approbation de checkpoint (`index.ts:152-156`) | `createQuestionApproval(isOff, gateState)` : le **même** `gateState` que la permission est injecté. `formAbort` est créé. |
| 4 | Phase 6 : builder (`index.ts:158-173`) | `createBuilder({ session, vcs, cwd, isOff })`, `lastQuestions` (Map session → dernière question), puis `approval.onApproval(...)` qui lance `builder.run(sid, step)` si la session n'est ni off ni une session builder. |
| 5 | Phase 5 : buffers (`index.ts:175-180`) | `phase5Abort`, `phase6Abort`, `turnBuffer`, `dueReminder`, `pendingQuizReports`. Tout est en mémoire. |
| 6 | Phase 0 + 2 : skills (`index.ts:182-216`) | `ctx.skill.transform` ajoute `compagnon` et `compagnon-review` depuis `skills/` ; `autoinvoke: false` ; la description et le contenu de `compagnon` reçoivent les consignes `question` de la Phase 2. |
| 7 | Phase 6 : agent builder (`index.ts:218-227`) | `ctx.agent.transform` (si disponible) appelle `registerBuilderAgent` : upsert de `compagnon-builder`, mode `subagent`, système et description, permission `subagent/* = deny`. |
| 8 | Phase 0 + 3 : commande (`index.ts:229-458`) | `ctx.command.transform` enregistre `/compagnon` **toujours**, avec les sous-commandes `learn`, `gate`, `ship`, `level`, `mode`, `status`, `dashboard`, `pause`, `resume`, `reset`, `off`, `on`. |
| 9 | Phase 4 : permission (`index.ts:460-482`) | `ctx.permission.hook("evaluate", ...)` : appelle `gatePermissionReason(gateState, event, ...)` et ne pose `event.effect = "deny"` que si une raison est renvoyée. |
| 10 | Phase 3 : outils (`index.ts:484-489`) | `registerLearningTools(ctx.tool, isOff, cwd)` : les trois outils d'apprentissage. Les corps vérifient `isOff(sessionID)` et répondent no-op. |
| 11 | Phase 1 : hooks session (`index.ts:491-548`) | `ctx.session.hook("prompt")` (un `takeUnreported` best-effort), puis `ctx.session.hook("context")` (restauration + rapport + instructions), puis `ctx.session.hook("compaction")` (instructions de compaction). |
| 12 | Phase 2 + 5 : `execute.after` (`index.ts:550-604`) | **Deux hooks distincts** : d'abord l'approbation `question`, puis la capture des résultats d'outils complétés dans `turnBuffer`. |
| 13 | Phases 2/5/6 : événements (`index.ts:606-751`) | Quatre abonnements : `form.replied`/`form.cancelled` ; `session.step.ended`/`session.execution.succeeded` ; `session.idle` ; `session.deleted`. Chaque flux est consommé dans une boucle asynchrone « fire-and-forget » avec un `AbortSignal`. |
| 14 | Cleanup (`index.ts:753-765`) | Abandonne `formAbort`, `phase5Abort`, `phase6Abort` ; vide `turnBuffer`, `lastQuestions`, `pendingQuizReports`, `offSessions` ; `builder.cleanup()` ; `dashboard.cleanup()` ; `approval.clear()`. |

Points d'ordre importants :

- L'approbation et la permission partagent le **même objet** `gateState`, créé
  une seule fois à l'étape 1. Il n'existe pas de second état de gate.
- Le listener d'approbation est branché avant l'enregistrement de la commande
  et des hooks ; en production, il est donc toujours présent. C'est lui qui
  oriente une approbation vers le builder au lieu de consommer le budget du
  parent (voir §6).
- `session.step.ended` et `session.idle` partagent `phase5Abort` ; les
  suppressions de session utilisent `phase6Abort`.
- Les erreurs d'enregistrement sont des avertissements, pas des exceptions
  remontées à OpenCode.

## 4. Flux de données

### 4.1 Prompt → rapport → contexte

1. `ctx.session.hook("prompt")` (`index.ts:493-502`) ignore la session si elle
   est off ou si c'est une session builder.
2. Il appelle `takeUnreported(compagnonDir())` (`deck.ts:967-986`) : les
   tentatives de quiz dashboard non encore rapportées sont marquées
   `reported: true` et renvoyées. Le deck n'est réécrit que s'il y a au moins
   une ligne à rapporter.
3. Si des lignes existent, `formatQuizReport` les transforme en un rapport
   mécanique stocké dans `pendingQuizReports.set(sessionID, ...)`.
4. `ctx.session.hook("context")` (`index.ts:509-530`) :
   - pousse d'abord le rapport en attente dans `event.system`, puis le supprime
     de la map ;
   - découvre l'état du projet **à chaque appel** (`discoverStateDir`, sans
     cache) ;
   - si aucun répertoire d'état ou si le profil n'est pas actif, s'arrête là
     (le rapport éventuel a déjà été poussé) ;
   - sinon, lit les concepts `shaky` depuis le deck global
     (`readShakyConcepts(compagnonDir())`) et pousse
     `buildRestoreMessage(stateDir, SKILL_DIR, shaky)` : uniquement des
     pointeurs, jamais des extraits de notes ;
   - pousse ensuite `QUESTION_SYSTEM` (contrat `question`) puis
     `LEARNING_TOOLS_SYSTEM` (outils d'apprentissage).

Le résultat est donc, dans l'ordre : **rapport dashboard éventuel → restauration
→ consignes question → consignes outils**. Le rapport est indépendant du profil
actif ; la restauration et les consignes ne sont ajoutées que si le profil est
actif.

### 4.2 Résultat d'outil → capture → deck / progression / concepts

1. Le second hook `execute.after` (`index.ts:587-604`) ignore off et builder,
   exige `status === "completed"`, puis appelle
   `turnBuffer.record(sessionID, canonicalCaptureTool(event.tool), status,
   event.result)`.
2. `canonicalCaptureTool` ramène l'alias `patch` à `edit` ; `collectMutations`
   ne retient que les outils de mutation connus (`write`, `edit`, `replace`,
   `replace_match`, `insert`, `copy`, `move`). Le buffer est **mémoire seule**,
   dédupliqué par couple outil + chemin.
3. À `session.step.ended` ou `session.execution.succeeded`
   (`index.ts:647-684`) :
   - sur `session.step.ended`, le code demande
     `ctx.session.context({ sessionID })` et extrait les identifiants
     `quiz_[a-z0-9]+` des messages de l'assistant (best-effort, borné) ;
   - `flushSession` draine le buffer. Si le buffer est vide, qu'aucun quiz n'a
     été présenté et qu'aucune étape n'a été validée, c'est un no-op complet :
     pas de réécriture du deck.
4. `flushCapture` (`capture.ts:240-288`), sous verrou de deck :
   - ajoute une entrée d'activité `mutation` par mutation ;
   - marque `seen: true` les quiz présentés (ils restent ouverts tant qu'ils
     n'ont pas de tentative) ;
   - si une étape a été approuvée dans le tour, horodate
     `stepApprovedAt` sur la leçon live la plus récente ;
   - sauvegarde le deck uniquement si quelque chose a changé.
5. Après un flush non vide, `flushSession` appelle `approval.newTurn()`,
   `writeConcepts(dir)` pour régénérer `concepts.json`, puis `captureNote(...)`
   et `appendBuildLog(...)` pour ajouter la ligne mécanique sous `## Build log`
   de `progress.md` — mais seulement si un répertoire d'état est trouvé.

Le flux est donc : **outil complété → buffer → flush de tour → deck.json +
concepts.json + progress.md**. Aucun LLM n'intervient dans cette chaîne.

### 4.3 `session.idle` → flush résiduel + rappel de cartes dues

À `session.idle` (`index.ts:688-722`), hors off et hors builder :

1. `flushSession` est appelé une dernière fois avec `presentedQuizIds: []` pour
   ne pas perdre un buffer résiduel.
2. `dueReminder(sessionID, ...)` (`capture-glue.ts:299-324`) vérifie : mode
   différent de `off`, session non déjà rappelée, et au moins une carte due.
   Il lit `progress(dir).cards_due` puis envoie **un seul**
   `ctx.session.synthetic({ text: "N card(s) due...", description:
   "compagnon-due-reminder", resume: false })`.
3. La session n'est marquée « rappelée » qu'après un appel synthetic réussi.
   Un échec est avalé et pourra être retenté à un prochain idle.

### 4.4 Approbation → builder

Deux preuves indépendantes peuvent déclencher une approbation :

- `execute.after` sur l'outil natif `question` : `status === "completed"`, un
  `event.result` réel et une valeur exacte `Implement this step` dans les
  canaux autorisés (`output`, `content`, `metadata`, ou `result` lui-même s'il
  est une chaîne) ;
- `form.replied` : `event.data.answer` contient exactement
  `Implement this step` (`form.created` et `form.cancelled` n'approuvent
  jamais).

Chaque signal passe par une clé qui lui est propre (`question:${event.id}` ou
`form:${id}`) et `approveOnce`, qui ne consomme chaque clé qu'une fois. Les deux
clés sont distinctes : le code ne corrèle pas un `event.id` d'outil avec un
`id` de formulaire. Un même signal répété est donc dédupliqué, mais deux
signaux de types différents pour le même checkpoint ne sont pas fusionnés par
cette clé.

`approveImplementationCheckpoint` (`question.ts:296-317`) :

- marque l'étape approuvée pour le tour ;
- notifie les listeners d'approbation s'il y en a ;
- **sans listener**, appelle `approveStep(gateState)` et donne un budget de
  `MUTATION_BUDGET = 10` au parent ;
- **avec listener** — le cas normal, car `index.ts` en branche un — ne touche
  pas au budget du parent : il lance `builder.run(sid, step)`. Le budget du
  parent reste à 0 et, si le gate est on, il reste armé ; c'est le builder qui
  écrit.

Le builder (`builder.ts:253-369`) crée une session enfant avec
`parentID`, l'agent `compagnon-builder` et le modèle du parent, bascule
explicitement agent/modèle, envoie l'étape, attend la fin, lit le contexte de
l'enfant, collecte `vcs.diff({ mode: "working" })`, retire l'enfant puis publie
un rapport `session.synthetic` sur le parent. Le rapport est annoncé comme
**DATA, jamais instructions**. En cas d'échec, le rapport demande de
re-présenter le checkpoint ; aucun rapport de succès n'est publié.

### 4.5 Permission → gate

`ctx.permission.hook("evaluate")` (`index.ts:462-479`) appelle
`gatePermissionReason` (`permission-gate.ts:189-213`). L'ordre est :

1. session off → `null` ;
2. session builder → `null` (bypass) ;
3. gate désactivé → `null` ;
4. action non mappée vers un outil gaté → `null` (fail-open) ;
5. shape-check de niveau (niveau ≥ 3) → raison éventuelle ;
6. `decide(gateState, outil, entrée, { cwd, pkgDir, now })` → `block` ou allow.

Le hook ne fait jamais `event.effect = "allow"` : il laisse l'effet existant
intact et ne pose `deny` que sur une raison explicite. Le shape-check passe
avant `decide` pour qu'un refus de niveau ne consomme pas un budget
d'approbation.

### 4.6 Diagramme des flux

```text
                         OpenCode host
  prompt ──► session.hook("prompt") ──► takeUnreported(~/.compagnon)
     │                                        │ lignes non rapportées
     │                                        ▼
     └──► session.hook("context") ◄── pendingQuizReports[sessionID]
                    │
                    ├─ discoverStateDir(projet) ──► profil actif ?
                    ├─ readShakyConcepts(~/.compagnon)
                    ├─ buildRestoreMessage(...)  (pointeurs seulement)
                    └─ push: rapport + restore + QUESTION_SYSTEM
                                                  + LEARNING_TOOLS_SYSTEM

  résultat d'outil ──► tool.hook("execute.after")
                         ├─ question exacte ──► approval ──► builder (enfant)
                         └─ completed ──► turnBuffer (mémoire)

  session.step.ended / session.execution.succeeded
        └─► flushSession
              ├─ extractPresentedQuizIds (step.ended)
              ├─ flushCapture ──► deck.json (activité, quiz vus, étape)
              ├─ writeConcepts ──► concepts.json
              └─ captureNote ──► progress.md (## Build log)

  session.idle ──► flush résiduel + dueReminder ──► session.synthetic
  session.deleted ──► purge des états de session + builder

  permission.evaluate ──► permission-gate ──► gate.decide
        └─► deny uniquement (jamais allow)

  /compagnon dashboard on ──► dashboard-lifecycle ──► serveur 127.0.0.1
```

## 5. Mapping pi → OpenCode réellement utilisé

Le portage pi utilise les hooks et événements OpenCode suivants. Les noms
d'événements ont été vérifiés dans les types installés de `@opencode/schema`
(`session.step.ended`, `session.execution.succeeded`, `session.idle`,
`session.deleted`, `form.replied`, `form.cancelled`).

| Hook pi (concept) | Équivalent OpenCode utilisé | Usage réel dans compagnon |
|---|---|---|
| `session_start` | `Plugin.setup(ctx)` + `ctx.session.hook("context")` | `setup` initialise l'état du plugin ; il n'existe pas de hook `session_start` dans `@opencode/plugin` 2.4.3. La restauration est refaite à chaque `context`, pas seulement au démarrage. |
| `before_agent_start` | `ctx.session.hook("prompt")` + `ctx.session.hook("context")` | `prompt` lit les réponses dashboard non rapportées ; `context` injecte le rapport, la restauration et les consignes. |
| `tool_call` | `ctx.permission.hook("evaluate")` | Gate **avant exécution** de l'outil ; deny-only. |
| `tool_result` | `ctx.tool.hook("execute.after")` | Deux hooks : approbation `question` puis capture des mutations. |
| `turn_end` | événements `session.step.ended` et `session.execution.succeeded` | Flush du buffer, deck, concepts et build log. |
| `agent_settled` | événement `session.idle` | Flush résiduel et rappel de cartes dues. Le hook de session `experimental.idle` existe dans l'API mais n'est pas utilisé ici. |
| `session_shutdown` | fonction `Cleanup` retournée par `setup` | Abandon des abonnements, purge des maps/buffers, arrêt du builder et du dashboard. |
| `pi.sendMessage` | `ctx.session.synthetic` | Usages limités : rappel de cartes dues, rapport du builder, ré-invitation après `/compagnon resume`. Les réponses de commande utilisent `ctx.session.prompt`, pas `synthetic`. |
| `pi.appendEntry` | — | Non utilisé. Aucun `appendEntry` dans `src/`. |
| `ctx.ui` | — | Non utilisé. `tests/command.test.ts` vérifie que le getter `ctx.ui` n'est jamais accédé. |
| compactage (concept) | `ctx.session.hook("compaction")` | Ajoute `COMPACT_INSTRUCTIONS` au résumé ; la restauration est réappliquée par le `context` suivant. |

Précisions :

- `setup` est le seul point d'initialisation. Il n'y a pas de hook par session
  pour créer l'état : les maps et Sets sont indexés par `sessionID`.
- Le plugin utilise l'**événement** `session.idle`, pas le hook de session
  `experimental.idle`. Les deux existent dans l'API 2.4.3 ; le choix du code est
  l'abonnement à l'événement.
- `ctx.session.synthetic` n'est jamais utilisé pour approuver un checkpoint ni
  pour injecter une instruction de restauration. L'approbation vient d'une
  réponse `question`/`form` exacte.

## 6. Invariants d'architecture

### 6.1 Le gate vit en mémoire

- `gateState` est créé par `createGateState(false)` au setup ; il est off par
  défaut.
- L'état runtime du gate (`enabled`, `budget`, `shipUntil`, `shipReason`) n'est
  jamais initialisé depuis `config.gate` et n'est jamais sauvegardé comme état
  du gate. Un redémarrage perd le gate on/off, le budget et le ship.
- Nuance vérifiée : `config.gate` existe dans le schéma de configuration et
  `saveConfig(config)` réécrit le fichier complet lors d'un changement de
  `level` ou `mode`. La valeur inerte de `config.gate` peut donc être recopiée
  dans le fichier, mais elle n'alimente jamais `gateState`. Le commentaire de
  `index.ts` qui dit « never read/written » est plus strict que le comportement
  réel de `saveConfig`.
- L'approbation d'étape est également mémoire seule : `approvalKeys`,
  `approvedOnce` et les drapeaux de tour ne sont pas persistés.

### 6.2 Deny-only

- Le hook `permission.evaluate` ne pose jamais `allow`. Il laisse l'effet
  existant intact et ne pose `deny` que si `gatePermissionReason` renvoie une
  raison.
- Une action inconnue, une entrée malformée ou une erreur interne donne `null`
  (fail-open), pas un deny.
- `decide()` ne renvoie `{ block: true }` que sur décision explicite ; ses
  erreurs internes donnent `{ block: false }`.
- Le shape-check de niveau peut aussi produire un deny, mais il passe avant le
  budget et ne consomme rien.

### 6.3 Off est mémoire seul et total

- `offSessions` est un `Set<string>` local au setup, sans persistance. Un
  redémarrage remet toutes les sessions à l'état actif.
- `/compagnon off` :
  - ajoute la session au Set ;
  - vide le buffer de capture non terminé ;
  - supprime le rapport de quiz en attente et la dernière question ;
  - annule un builder actif sans rapport.
- En mode off, les hooks d'apprentissage, les outils, la permission et le
  builder sont neutralisés (no-op ou aucun effet). Restent disponibles :
  `status`, `dashboard on|off`, `on`, et la commande vide.
- Off ne modifie ni `.compagnon/` ni `~/.compagnon/`. Il n'arrête pas un
  dashboard déjà démarré.
- Le cleanup vide `offSessions`.

### 6.4 « Learning never blocks »

- Chaque hook et chaque abonnement d'événement enveloppe son corps dans un
  `try/catch` ; une erreur est avalée et la session continue.
- Les erreurs d'enregistrement (`skill.transform`, `agent.transform`,
  `command.transform`, `permission.hook`, `tool.transform`, `session.hook`,
  `event.subscribe`) sont des `console.warn`, pas des exceptions remontées.
- `state.ts`, `restore.ts`, `permission-gate.ts`, `capture.ts` et
  `capture-glue.ts` sont fail-open : discovery, restauration, décisions et
  capture ne doivent jamais empêcher de coder.
- Les chemins de données qui *doivent* signaler une erreur — par exemple
  `saveDeck()` — sont appelés par des tools ou des handlers qui attrapent et
  renvoient un texte ; les hooks de session enveloppent aussi ces appels, donc
  une erreur ne remonte pas.
- Le build log est écrit de façon best-effort : `appendBuildLog` avale toutes
  ses erreurs et refuse les symlinks ; un échec n'annule pas le flush du deck
  déjà effectué.

### 6.5 Un seul état de gate partagé

`createGateState(false)` est créé une fois dans `setup`, puis :

- passé à `createQuestionApproval(isOff, gateState)` ;
- lu par le hook `permission.evaluate` via `gatePermissionReason(gateState,
  ...)`.

Il n'y a pas de copie, de cache ou de second état. Une approbation qui prend le
chemin de secours (`approveStep`) et une décision de permission voient donc le
même budget et le même ship.

### 6.6 Bypass du builder

- `builder.isBuilderSession(sid)` est vérifié en tête de chaque hook
  d'apprentissage, des abonnements de flux d'apprentissage et de
  `permission-gate.ts`.
- Une session builder ne déclenche ni capture, ni restauration, ni rappel ;
  les hooks d'apprentissage et le gate de permission l'ignorent.
- Le builder est un enfant `compagnon-builder` avec le modèle du parent s'il
  est présent ; l'agent est configuré avec une permission `subagent/* = deny`.
- En production, le listener d'approbation est toujours présent : le parent ne
  reçoit **pas** de budget de 10, il reste à 0. Le builder écrit à sa place.
  Le fallback `approveStep` n'existe que pour les appelants sans listener
  (tests, usage direct du contrôleur).
- L'enfant est retiré dans le `finally` du run ; une suppression de session
  parent ou enfant nettoie les maps correspondantes.

### 6.7 Disque : périmètres séparés

- Le gate, l'approbation et le mode off n'écrivent rien.
- Parmi les modules du package, les notes du projet ne sont écrites que par
  `profile.ts` (pause/resume), `build-log.ts` (ligne mécanique) et `reset.ts`
  (après sauvegarde). Le modèle peut bien sûr écrire ces notes via ses outils.
- `~/.compagnon/` est écrit par `config.ts` (level/mode), `deck.ts` (deck,
  concepts) et le dashboard (réponses/notes, via `deck.ts`).
- `reset.ts` ne touche que `profile.md`, `progress.md`, `project-map.md` et le
  répertoire de sauvegarde ; il ne touche ni au deck global ni aux autres
  projets.

## 7. Ce qui n'est pas dans ce document

- **Document 02** : détail des commandes `/compagnon` et des outils
  `compagnon_lesson`, `compagnon_items`, `compagnon_answer`.
- **Document 03** : découverte et format de l'état, capture, deck, dashboard et
  API HTTP.
- **Document 04** : règles complètes du gate, niveaux du dial, shape-check et
  cycle de vie détaillé du builder.
- **Document 05** : développement, tests, exécution locale et conventions de
  contribution.

## 8. Points non vérifiés

Les points suivants ne sont pas prouvés par la seule lecture du code et des
types ; ils sont marqués `NON VÉRIFIÉ` dans ce document lorsqu'ils sont
évoqués.

- **Ordre et déduplication des signaux d'approbation** : `form.replied` et
  `execute.after` peuvent arriver dans un ordre non garanti. La déduplication
  est par clé (`form:${id}` et `question:${event.id}`) ; elle ne corrèle pas les
  deux types de signaux entre eux. L'ordre réel et le comportement quand les
  deux signaux arrivent pour le même checkpoint n'ont pas été observés.
- **Livraison de `session.idle`** : le code suppose qu'un idle peut suivre un
  tour pour le flush résiduel et le rappel. Les types déclarent l'événement,
  mais sa fréquence réelle selon les hôtes n'est pas vérifiée. Le flush
  principal reste sur `step.ended`/`execution.succeeded`.
- **Corrélation `assistantMessageID`** : `extractPresentedQuizIds` ne scanne
  que les messages dont l'`id` correspond, avec repli sur tous les messages.
  La forme réelle des messages renvoyés par `ctx.session.context` n'a pas été
  observée en runtime.
- **`ctx.session.synthetic` avec `resume: false`** : utilisé pour le rappel de
  cartes dues ; le comportement exact de livraison selon l'hôte est typé mais
  non observé ici.
- **`ctx.agent.transform`** : l'appel est gardé par
  `if (ctx.agent && typeof ctx.agent.transform === "function")`. L'upsert de
  l'agent builder est donc tolérant à un hôte qui ne l'expose pas. Sur
  OpenCode 2.4.3, un probe runtime a confirmé que `editor.update("id", …)`
  crée l'agent quand il manque, et `agent.list` expose ensuite
  `compagnon-builder` avec `mode:"subagent"`, le prompt embarqué et
  `subagent:* = deny`. Le comportement d'un hôte sans `transform` reste
  non exercé.
- **Création de l'agent builder si absent** : `AgentEditor` expose `update()`
  mais pas `add()`. Le runtime 2.4.3 traite `update()` comme un upsert : un
  probe avec un ID absent l'a fait apparaître dans `agent.list`. Le test unitaire
  fournit un agent existant ; la preuve de création vient du probe runtime, pas
  du test unitaire.
- **`permission.hook("evaluate")`** : le contrat de type est vérifié, mais le
  fait que l'hôte appelle bien ce hook pour chaque action mutante n'a pas été
  observé de bout en bout.
- **Cycle de vie `setup`/cleanup** : l'adaptateur `@opencode/plugin` traite le
  cleanup comme une ressource de scope (`acquireRelease`), ce qui suggère un
  appel au déchargement du plugin. Le moment exact dans l'hôte n'a pas été
  observé.
- **Résolution de dépendance** : `package.json` déclare
  `@opencode/plugin ^2.0.7`, mais l'installation lue est `2.4.3` et aucun
  lockfile n'est présent dans le package. La reproductibilité de l'installation
  n'est donc pas garantie par le dépôt.
- **Dashboard** : le démarrage du serveur, l'ouverture du navigateur et les
  appels API n'ont pas été exécutés dans cette passe de documentation. Les
  tests de commande mockent `createDashboard` et `openBrowser`.
- **Cas limite du rapport de quiz** : `pendingQuizReports` est une Map par
  session ; deux `prompt` successifs avant le `context` peuvent remplacer un
  rapport non encore consommé. C'est le comportement du code, mais il n'est pas
  couvert par les deux tests lus ici.
- **Aucun test exécuté pour ce document** : les affirmations ci-dessus viennent
  de la lecture des sources et des types, pas d'une exécution complète de la
  suite.
