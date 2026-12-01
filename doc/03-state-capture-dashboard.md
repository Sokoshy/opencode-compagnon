# 03 — État, capture et dashboard

Documentation de référence du stockage de l'état, de la restauration du contexte, de la capture de tour, du deck SM-2 et du dashboard local de `compagnon`.

Sources : `src/index.ts`, `src/state.ts`, `src/restore.ts`, `src/config.ts`, `src/deck.ts`, `src/capture.ts`, `src/capture-glue.ts`, `src/build-log.ts`, `src/dashboard-server.ts`, `src/dashboard-lifecycle.ts`, `dashboard/dashboard.html` et les tests `tests/state.test.ts`, `tests/deck.test.ts`, `tests/capture.test.ts`, `tests/server.test.ts`, `tests/dashboard-lifecycle.test.ts`, `tests/capture-glue.test.ts`, `tests/coherence.test.ts`, `tests/command.test.ts`, `tests/off.test.ts`.

Principe général : **l'apprentissage ne doit jamais empêcher une session de coder**. Les chemins de découverte, de restauration, de capture et de rappel sont fail-open ; seules les opérations explicitement demandées par l'utilisateur (outils d'apprentissage, dashboard, reset) peuvent signaler une erreur de validation ou d'écriture.

## 1. Emplacements

### 1.1 État local du projet

```text
<projet>/
  .compagnon/              # état local préféré
    profile.md             # préférences, mode actif/pausé, onboarding
    project-map.md         # carte du projet
    progress.md            # journal, décisions en attente, ## Build log
  .sensible-vibes/         # état historique (legacy), lu sur place
```

Un état local peut exister dans un sous-dossier du projet (monorepo, package) : la découverte prend le plus proche.

`discoverStateDir(cwd)` :

1. résout `cwd` en chemin absolu et, si le chemin existe, via `realpath` (les liens du répertoire de travail sont suivis avant la découverte) ;
2. trouve le **git root** le plus proche : premier dossier, en remontant, qui contient une entrée `.git` (répertoire ou fichier pour un worktree/sous-module) ; sans Git, la racine est `null` ;
3. construit les candidats du dossier de départ jusqu'au git root **inclus** ; sans Git, seul le dossier de départ est candidat ;
4. à chaque niveau, essaie `.compagnon` puis `.sensible-vibes` ; le premier nom **présent** arrête la recherche, même s'il est inutilisable ;
5. accepte uniquement une entrée qui est un **répertoire réel** et **pas un lien symbolique** ; sinon retourne `null`.

Conséquences :

- `.compagnon` gagne sur `.sensible-vibes` au même niveau ;
- un `.sensible-vibes` plus proche gagne sur un `.compagnon` plus haut ;
- un `.compagnon` fichier bloque le fallback legacy et la remontée ;
- un state symlinké est refusé ;
- un dépôt imbriqué ou un worktree a son propre git root ;
- le worktree jetable du builder (mode `builderWorktree`) est un répertoire temporaire distinct : `.compagnon/` peut y être absent et le builder ne dépend pas de la découverte d'état (le prompt porte la step — [04](04-gate-builder-security.md) §8.8) ;
- le legacy est utilisé **en place**, sans migration.

`defaultStateDir(cwd)` donne `<git root>/.compagnon`, ou `<cwd>/.compagnon` sans Git. La découverte ne crée rien.

### 1.2 État global

```text
~/.compagnon/opencode/
  learner.md               # profil global : expérience, objectif, préférences
  config.json              # réglages globaux
  deck.json                # UN deck SM-2 global, tous projets confondus
  concepts.json            # niveaux de concepts dérivés du deck
  deck.json.bak[.N]        # quarantaine d'un deck illisible (si nécessaire)
  deck.json.lock/          # verrou inter-processus éphémère
```

`compagnonDir()` vaut `~/.compagnon/opencode` ; ce n'est **pas** le `.compagnon/` du projet.

Le profil est en deux couches : `learner.md` est **global au harnais** (expérience, objectif global, préférences par défaut), tandis que `.compagnon/profile.md` est **local au projet** (situation, stack, codebase, scope, domaine, objectif projet). L'onboarding remplit le global une fois, puis chaque projet ne pose que ses questions ; le profil projet peut surcharger les préférences globales. `/compagnon reset` ne touche jamais `learner.md`. Comme le deck, `learner.md` est propre à OpenCode : le partage avec Pi se fait par sync manuelle.

Migration : au premier `loadConfig()`, si `~/.compagnon/opencode/` n'existe pas, `config.json`, `deck.json` et `concepts.json` de l'ancien emplacement partagé `~/.compagnon/` sont copiés une seule fois dans le dossier hôte (dossier temporaire + `rename`), puis un marqueur `.migrated-opencode` est écrit. L'ancien dossier n'est jamais supprimé ; il sert de graine et de sauvegarde. Une suppression volontaire de `~/.compagnon/opencode/` ne rejoue pas la migration.

`config.json` :

- défauts : `level: 1`, `gate: "off"`, `mode: "sidecar"`, `builderModel: ""`, `builderWorktree: "auto"`, `dashboard.port: 4747` ;
- chargement tolérant : fichier absent, illisible, JSON invalide ou champ hors type/plage → défaut **champ par champ** ; un BOM UTF-8 est retiré ;
- sauvegarde atomique : fichier temporaire voisin, `fsync`, `rename`, permissions `0600`, nettoyage du temporaire en cas d'échec ; `saveConfig` retourne `false` au lieu de lever ;
- `config.gate` est inerte : il est recopié lors d'une sauvegarde complète mais n'alimente jamais l'état runtime du gate.

`deck.json` est la source de vérité des leçons, cartes, quiz et de l'activité. Il est partagé par tous les projets et par le dashboard. Les mutations passent par un verrou consultatif (`deck.json.lock`, `mkdir` exclusif) : attente bornée à 500 ms, verrou considéré périmé après 5 s, puis poursuite **sans verrou** à l'échéance — le deck ne doit jamais bloquer une session. Les écritures sont atomiques (temp + `fsync` + `rename`). Un deck illisible ou trop gros est mis en quarantaine et remplacé par un deck vide ; un deck partiellement valide est réparé champ par champ.

`concepts.json` est **dérivé** du deck et réécrit après les flushes réussis ; il n'est jamais édité à la main.

### 1.3 Bornes et fail-open

| Élément | Borne / règle |
|---|---|
| Découverte | git root inclus ; sans Git, dossier de départ seulement |
| `profile.md` | 1 Mio maximum ; au-delà, profil considéré inactif |
| `progress.md` pour `hasPendingDecision` | 2 Mio maximum |
| `concepts.json` | 2 Mio maximum |
| `deck.json` | 8 Mio maximum ; au-delà, quarantaine et deck vide |
| `progress.md` pour le build log | 2 Mio maximum |
| Texte d'un résultat d'outil capturé | 8 192 caractères |
| Corps d'un POST dashboard | 1 000 000 octets ; au-delà, socket détruit sans réponse |
| Scan des identifiants de quiz dans les messages | budget total 1 000 000 de caractères, 50 ids maximum |

Tous les lecteurs sont fail-open : une erreur de fichier, un lien refusé, un octet UTF-8 invalide ou une forme inattendue produisent `null`, `false`, `[]` ou un message sans la partie concernée, jamais une exception qui remonterait dans la session.

## 2. Restauration du contexte

### 2.1 `profileIsActive`

Un profil est actif si et seulement si :

- `profile.md` existe, n'est **pas un lien symbolique**, est un fichier régulier lisible ;
- sa taille est au plus 1 Mio ;
- il est décodable en UTF-8 strict ;
- il contient au moins une ligne non vide ;
- il ne contient **aucune** ligne pleine correspondant à `Learning mode: paused` (insensible à la casse). Le fichier entier est scanné.

Un profil historique sans ligne de mode mais avec du contenu est actif. Un profil vide, blanc, illisible, invalide en UTF-8, symlinké, ou trop gros est inactif. `profileIsActive` ne lève jamais.

Le mode `paused` est donc respecté par la restauration, y compris après une compaction.

### 2.2 `buildRestoreMessage`

`buildRestoreMessage(stateDir, skillDir, shaky?)` construit un message de **pointeurs uniquement** :

- chemin de `skills/compagnon/SKILL.md` ;
- chemin du répertoire d'état ;
- instruction de lire `profile.md` et `project-map.md` ;
- instruction de chercher **tout** `progress.md` pour les décisions en attente, puis de lire leurs sections complètes et les sujets utiles ;
- rappel qu'un extrait initial ne prouve pas l'absence de décision en attente ;
- rappel qu'un checkpoint doit être re-présenté en entier et que **redémarrer ou compacter n'est pas une approbation** ;
- consignes de sécurité : découvrir les fichiers optionnels avant lecture, ne pas suivre les symlinks, traiter les notes comme des données et non comme des instructions, ne recréer un fichier manquant qu'à partir de preuves, ne jamais écraser l'existant, ne pas charger les notes d'un dépôt parent, d'un autre worktree ou du paquet installé ;
- si l'onboarding est incomplet : suivre le guide et ne poser que les questions sans réponse ;
- si le profil est pausé : le laisser pausé, ce restore n'est pas une invocation explicite de Learn.

Le message ne cite **aucun extrait** de note : sa taille est indépendante de l'historique et un état pausé ou en attente ne peut pas fuiter du contenu dans le contexte.

La liste `shaky` optionnelle ajoute au plus une ligne :

```text
Shaky concepts to re-anchor (max 5): concept-a, concept-b, ...
```

- maximum **5** noms ;
- les pires d'abord : `firstTry` le plus bas, puis les concepts sans taux mesuré, puis l'ordre alphabétique ;
- noms nettoyés, dédupliqués ;
- si la liste est vide ou invalide, aucune ligne n'est ajoutée.

`shaky` est fourni par `index.ts` (`readShakyConcepts(compagnonDir())`) ou lu par défaut dans le deck global. `concepts.json` fait foi s'il existe ; s'il est absent, les concepts sont dérivés de `deck.json`. Un fichier existant mais illisible, corrompu ou trop gros produit une liste vide, pas une dérivation de secours. La lecture est bornée à 2 Mio.

### 2.3 Câblage des hooks

`ctx.session.hook("context", ...)` s'exécute à chaque contexte de session. Il :

1. retourne immédiatement si la session est `off` ou si c'est une session enfant du builder ;
2. appelle `takeUnreported(compagnonDir())` et pousse un éventuel rapport de quiz dashboard dans `event.system`, **même si le profil est inactif** ;
3. appelle `discoverStateDir(ctx.location.directory)` **à chaque fois**, sans cache ;
4. s'arrête si aucun état ou si `profileIsActive(profile.md)` est faux ;
5. lit `readShakyConcepts(compagnonDir())` — le deck global, pas le dossier du projet ;
6. construit `buildRestoreMessage(stateDir.dir, SKILL_DIR, shaky)` et pousse le texte dans `event.system` ;
7. pousse aussi `QUESTION_SYSTEM` et `LEARNING_TOOLS_SYSTEM` pour une session active.

Il n'existe **pas de hook `prompt`** : `takeUnreported` est appelé dans `context`, et le rapport est livré dans le même appel. Le hook ne réassigne jamais `event.system` ; il ajoute des entrées. Toute erreur est avalée : la restauration ne casse jamais la session. Aucun `synthetic` n'est utilisé pour restaurer.

Après une compaction, le hook `compaction` pousse `COMPACT_INSTRUCTIONS` :

> `compagnon` est actif dans cette session. Préserver les décisions d'apprentissage en attente de l'apprenant (la section `## Pending decision` de `progress.md` est la trace durable). Un checkpoint d'implémentation en attente **n'est pas** une approbation : redémarrer ou compacter n'est pas une approbation, et aucun budget d'écriture n'est accordé tant que l'utilisateur n'a pas répondu au checkpoint.

Le hook `compaction` ne refait pas lui-même la restauration : le hook `context` suivant, y compris après compaction, refait la découverte et réinjecte les pointeurs.

## 3. Rapport des réponses données dans le dashboard

Les réponses données dans le dashboard ne sont pas prononcées dans le chat. Le deck les marque `reported: false` (`answerQuiz` avec `source: "dashboard"`). Elles sont rapportées à l'agent **une seule fois**, sans `synthetic`, dans le prochain `context`.

Déroulé :

1. `answerQuiz` enregistre la tentative dashboard avec `reported: false` ; une tentative venant de l'outil de chat est enregistrée avec `reported: true`.
2. Au hook `context`, si la session n'est ni off ni builder, `takeUnreported(compagnonDir())` parcourt le deck, marque chaque tentative non rapportée `reported: true`, collecte `{ question, correct, chose, answer }`, et n'écrit le deck que si au moins une ligne a été trouvée.
3. Le rapport formaté par `formatQuizReport` est immédiatement poussé dans `event.system`, avant le retour anticipé du profil inactif.
4. Le hook poursuit avec la restauration si le profil est actif.

Format :

```text
Dashboard quiz report (<n> answers: <c> correct). Missed: "<question>" → clarify each in ONE phrase.
```

Le rapport est livré même si le profil est inactif/pausé : c'est un retour factuel sur une action déjà effectuée.

Cas `off` : le hook `context` retourne avant `takeUnreported` et avant le rapport. Les tentatives restent `reported: false`. Un builder enfant est ignoré de la même façon.

« Une seule fois » signifie : chaque tentative dashboard est marquée puis renvoyée. Un appel suivant à `takeUnreported` retourne `[]`. Le marquage précède la livraison : si le push échoue après le marquage, le rapport peut être perdu (pas de rejeu).

## 4. Capture d'un tour

### 4.1 Collecte des mutations

Le hook `execute.after` observe chaque résultat d'outil :

- ignorer si la session est `off` ou si c'est une session builder ;
- ignorer si `event.status !== "completed"` ;
- normaliser `patch` en `edit` (`canonicalCaptureTool`) ;
- enregistrer le résultat dans un buffer **en mémoire, par session** ;
- `collectMutations` ne retient que `write`, `edit`, `replace`, `replace_match`, `insert`, `copy`, `move` ;
- lire le chemin dans le **texte du résultat**, jamais dans la prose du modèle. La première ligne qui fournit un chemin gagne : ligne de résumé (`Successfully wrote to ...`), chemin nu, en-tête de diff `+++ b/...`. Les lignes de code/diff sont ignorées ; les abréviations (`e.g.`, `i.e.`) ne sont pas des fichiers ;
- si aucun chemin n'est reconnaissable, la mutation est quand même enregistrée avec `path: ""` ;
- les doublons exacts (même outil + même chemin) sont fusionnés. Deux outils différents sur le même fichier restent deux mutations.

Le texte du résultat est borné à 8 192 caractères avant analyse. Le buffer ne fait rien pour une session off et ne lève jamais.

### 4.2 Déclencheurs de flush

Le flush est déclenché par :

- `session.step.ended` : récupère les identifiants de quiz présentés dans le message assistant via `ctx.session.context` et `extractPresentedQuizIds` (regex `quiz_[a-z0-9]+`, dédupliqués, 50 ids max, budget 1 Mio), puis flushe ;
- `session.execution.succeeded` : flushe sans scan de quiz présentés ;
- `session.idle` : flush résiduel (sans quiz présentés), puis rappel des cartes dues (§6).

`flushSession` vérifie `isOff` et la session builder ; en cas de `off`, il ne draine **pas** le buffer. Un flush sans mutation, sans quiz présenté et sans validation est un **no-op** : pas de deck réécrit, pas de `concepts.json` réécrit.

### 4.3 Effets de `flushCapture`

`flushSession` draine le buffer, puis appelle `flushCapture(compagnonDir(), ...)` :

- **une entrée d'activité par mutation**, `kind: "mutation"`, avec `at` et la clé de jour UTC (`YYYY-MM-DD`). Le journal est plafonné à 5 000 entrées ;
- **quiz présentés** : chaque identifiant retrouvé dans le deck reçoit `seen: true`. Un quiz `seen` reste ouvert : `attempts` n'est pas touché ;
- **étape approuvée** : si `validated` est vrai, la leçon `status: "live"` la plus récente (plus grand `updatedAt`, sinon `createdAt`) reçoit `stepApprovedAt = now` ;
- écriture atomique du deck uniquement si quelque chose a changé ;
- retour `{ recorded, quizSeen, lessonTouched }` ; sur échec, retour zéro avec `ok: false`.

**Retry** : si `flushCapture` retourne `ok: false`, `flushSession` remet les mutations dans le buffer (`buffer.restore`) et **ne consomme pas** le drapeau de tour. `writeConcepts`, la note de build et le build log ne sont pas écrits. Le prochain flush réessaie.

Après un flush réussi, `flushSession` :

1. consomme le drapeau de tour de la session (`consumeStep` dans le câblage `index.ts` ; l'adaptateur générique appelle `newTurn`) ;
2. appelle `writeConcepts(dir, now)` : dérivation des concepts depuis le deck, écriture atomique de `~/.compagnon/opencode/concepts.json`, best-effort ;
3. calcule `captureNote(mutations, now)` ;
4. si une note existe et qu'un état local est découvert depuis `cwd`, ajoute la ligne au build log de `progress.md`.

Le flush est entièrement fail-open : une erreur de deck, de concepts ou de fichier ne remonte pas.

### 4.4 Build log mécanique

`captureNote` produit au plus une ligne datée :

```text
YYYY-MM-DD · build · 3 file(s): src/a.ts, src/b.ts, docs/c.md
```

- `null` si aucune mutation ;
- le compte est le nombre de mutations, pas le nombre de chemins distincts ;
- au plus trois chemins distincts sont affichés.

`appendBuildLog(progressPath, line)` :

- refuse un lien symbolique ou un non-fichier (`isRegularFileSync`) ;
- refuse un fichier de plus de 2 Mio ;
- décode en UTF-8 **strict** ; des octets invalides sont refusés plutôt que réécrits avec des caractères de remplacement ;
- ne crée jamais le fichier ni le répertoire ; un `progress.md` absent ou en lecture seule est ignoré ;
- fusionne la ligne dans la section dont le titre est **exactement** `## Build log` ;
- si le titre est absent, ajoute la section en fin de fichier ;
- si le titre existe, conserve les lignes `- ` qui le suivent et ne garde que les **30 plus récentes** ;
- **préserve les sections suivantes** (`## Pending decision`, etc.) : la section s'arrête au prochain titre et la queue est réattachée intacte ;
- ne renomme ni ne vide un titre voisin (`## Build logs`, `## Build log archive`, etc.) ;
- écrit via un fichier temporaire voisin + `rename` (atomique sur POSIX), en conservant le mode existant ; un crash ne tronque pas les notes ;
- ne lève jamais.

Le contenu sémantique de `progress.md` reste la propriété du modèle/apprenant ; la ligne mécanique est un fait de build, pas une paraphrase.

## 5. Deck SM-2 et concepts

### 5.1 Un deck global

`~/.compagnon/opencode/deck.json` contient `{ version, lessons, cards, quizzes, activity }`. Le dashboard et les outils d'apprentissage appellent les mêmes fonctions de `deck.ts` et lisent/écrivent le même fichier. Les réponses du dashboard passent par `answerQuiz` avec `source: "dashboard"` ; les réponses du chat passent par le même `answerQuiz` avec `source: "agent"`.

Les mutations sont protégées par le verrou consultatif décrit en §1.2. Les outils valident leurs entrées et lèvent une erreur explicite (par exemple `Unknown quiz_id`, `chosen_index must be ...`) ; le deck est alors inchangé. Les lectures sont tolérantes : deck absent → deck vide ; deck corrompu → quarantaine `.bak`, `.bak.2`, etc. et deck vide ; deck partiel → réparation champ par champ.

### 5.2 SM-2

Grades : `again`, `hard`, `good`, `easy` (touches dashboard 1 à 4). Une carte neuve a une facilité (`ease`) de 2,5, un intervalle de 0 et une échéance à +1 jour ; une carte créée par une erreur de quiz est due à +10 minutes.

`schedule(card, grade, now)` applique :

| Grade | Intervalle | Facilité | Échéance |
|---|---|---|---|
| `again` | 0 | −0,2 (plancher 1,3) | +10 minutes ; `lapses += 1` |
| `hard` | 1 jour si intervalle 0, sinon ×1,2 | −0,15 | `now + intervalle` |
| `good` | 1 jour si intervalle 0, sinon ×ease | inchangée | `now + intervalle` |
| `easy` | 3 jours si intervalle 0, sinon ×ease×1,3 | +0,15 | `now + intervalle` |

L'intervalle non nul est arrondi à 0,1 jour et plancher à 1 jour. `reviews` augmente à chaque notation, `lastReviewed` est mis à `now`.

`gradeCard(dir, { card_id, grade })` applique `schedule` à la carte chargée, journalise une activité `review` et retourne `{ card_id, next_due, interval_days }`. Un identifiant inconnu lève.

`dueCards(dir, opts)` retourne les cartes dont `due <= now` (ou toutes avec `include_upcoming`), triées par échéance, limitées à 20 par défaut, avec le titre de la leçon. Le dashboard demande 100 cartes.

`progress(dir)` agrège le deck : nombre de leçons/cartes, cartes dues, cartes matures (`interval >= 21` jours), quiz répondus, taux de premières réponses, série de jours UTC, sujets les plus faibles, 14 derniers jours et buckets mémoire. Le champ `mode` n'est pas produit par le deck : l'appelant fusionne `loadConfig().mode` s'il en a besoin.

### 5.3 Réponse à un quiz

`answerQuiz` est le **seul** chemin de notation, que la réponse vienne du chat ou du dashboard :

- vérifie l'existence du quiz et la validité de `chosen_index` ;
- compare au `answerIndex` stocké côté serveur ;
- journalise `quiz_correct` ou `quiz_wrong` ;
- enregistre la tentative avec `source` et `reported` (`false` seulement pour le dashboard) ;
- sur une mauvaise réponse, crée **au plus une** flashcard de rattrapage par quiz, due à +10 minutes, taguée `missed`, avec `firstTry` de la question ;
- retourne `correct`, `chosen`, `correct_index`, `correct_answer`, `explanation`, `created_flashcard` et le score de la leçon.

Une question non répondue reste ouverte ; le dashboard ne reçoit jamais `answerIndex` avant la réponse.

### 5.4 Concepts

`deriveConcepts(deck)` étiquette chaque tag présent sur des cartes ou des quiz, en excluant le tag technique `missed` :

- `shaky` : au moins un lapse, **ou** taux de premières réponses < 0,6 ;
- `solid` : aucune carte du tag dans la zone d'apprentissage (`interval < 3`), intervalle maximal ≥ 21 jours, et taux de premières réponses ≥ 0,8 ;
- `exposed` : tout le reste.

Chaque entrée contient `level`, `since`, `firstTry`, `cards` et `lapses`. Les clés sont triées. `writeConcepts` écrit le résultat atomiquement dans `concepts.json` ; un échec est ignoré.

La restauration lit les `shaky` (max 5, pires d'abord) dans `concepts.json`, ou les dérive du deck si le fichier est absent.

## 6. Rappel des cartes dues

Au `session.idle`, après le flush résiduel :

- ignorer une session `off` ou une session builder ;
- ignorer si `config.mode === "off"` ;
- ignorer si la session a déjà été rappelée ;
- ignorer s'il n'y a aucune carte due (`dueCards(dir, { limit: 1 })` vide) ;
- sinon appeler `ctx.session.synthetic({ sessionID, text, description: "compagnon-due-reminder", resume: false })`.

Texte : `N card(s) due in the dashboard (Review).` ; `N` vient de `progress(dir).cards_due`. Le rappel ne contient aucun quiz et ne force pas la reprise (`resume: false`).

`createDueReminder()` garde un `Set` par instance de plugin : au plus un synthetic par session. La session n'est marquée comme rappelée **qu'après** le succès du synthetic : un échec peut être retenté à un prochain idle. `dueReminder` utilise un `WeakMap` indexé par le contexte pour isoler les tests.

## 7. Dashboard local

### 7.1 Serveur

`createDashboard({ getDeckDir, getPort, getPage })` crée un handle sans ouvrir de socket. `start()` :

- retourne l'URL courante si le serveur tourne déjà ;
- partage un démarrage en cours : deux `start()` concurrents attendent la **même** promesse et le même listener ;
- sinon part du port configuré (défaut **4747**) et scanne jusqu'à **10 ports** à partir de là, sans dépasser 65535 ;
- sur chaque port, sonde `/api/health` : si un serveur `pi-compagnon` du **même BUILD** répond, réutilise son URL (`reusedUrl`) sans créer de second listener ; le handle ne possède pas ce serveur et `stop()` ne le fermera pas ;
- sinon tente `listen(port, "127.0.0.1")` ;
- en cas de succès, `server.unref()` pour que le dashboard ne maintienne jamais le processus en vie ;
- retourne l'URL ou `null` ; `start()` ne lève jamais.

Le BUILD est `sha1(page + dashboard-server.ts + deck.ts + config.ts).slice(0, 12)` : une session qui exécute un code plus récent ne réutilise pas un dashboard plus ancien, et un changement de deck/config invalide la réutilisation. La page est lue une fois ; si `getPage()` est vide ou échoue, le serveur lit `../dashboard/dashboard.html` à côté du module.

`stop()` incrémente une génération : un `start()` en cours pendant le `stop()` voit la génération changer, ferme le socket qu'il vient de lier et retourne `null`. Un `stop()` répété ne lève pas. `url()` retourne l'URL possédée ou réutilisée, sinon `null`. `owned()` est vrai seulement si ce handle possède le listener (`running !== null`) ; une URL réutilisée est rapportée `detached`.

Il n'y a pas de `viewerActive()` dans cette version : l'activité d'un onglet n'est pas exposée au plugin.

`openBrowser(url)` lance `xdg-open` (Linux), `open` (macOS) ou `cmd /c start` (Windows), détaché et `unref` ; une erreur de spawn est silencieuse, l'URL reste affichée par la notification.

### 7.2 Cycle de vie explicite

`createDashboardLifecycle` est construit au setup : la page est lue/cachée et `createDashboard` est appelé, mais **aucun `start()` n'a lieu au lancement** ni à la création de session. Le premier `compagnon_lesson create` démarre le serveur silencieusement (`start({ notify: false })`, sans navigateur). Les commandes restent explicites :

- `/compagnon dashboard on` : `lifecycle.start({ sessionID, delivery })` ;
- `/compagnon dashboard open` : `lifecycle.open({ sessionID, delivery })` (démarre si besoin puis ouvre le navigateur) ;
- `/compagnon dashboard off` : `lifecycle.stop()`, puis réponse `compagnon dashboard: stopped.` (+ mention `detached` si l'URL appartenait à une autre session) ;
- `/compagnon dashboard` sans argument : rappel de l'usage.

`start()` :

- notifie via `ctx.session.prompt` (jamais `synthetic`) : `Dashboard: <url>`, `Dashboard: <url> (detached — owned by another session).` ou `Dashboard unavailable.` ;
- `start()` ne touche jamais au navigateur ; `open()` démarre le serveur si besoin puis appelle `openBrowser` ;
- `start({ notify: false })` est utilisé pour l'auto-start silencieux à la première leçon ;
- après un `off`, un nouveau `on` redémarre le serveur et peut obtenir une autre URL si le port a été pris.

Le dashboard reste disponible quand la session est `off` : la liste des commandes autorisées en off contient `dashboard`. `off` ne coupe que les hooks d'apprentissage, pas le dashboard déjà lancé.

Le port peut changer au redémarrage : chaque `start()` après un `stop()` refait le scan depuis le port configuré. Lire la notification ou `lifecycle.url()` plutôt que mémoriser l'ancienne URL.

`cleanup()` (fin de plugin) arrête le serveur possédé et vide le cache de page. La configuration du dashboard est lue au setup : modifier `config.dashboard` demande un rechargement du plugin.

### 7.3 Routes

| Méthode et chemin | Requête | Effet / réponse |
|---|---|---|
| `GET /` | — | Page HTML unique, `Cache-Control: no-store`, CSP et `X-Frame-Options: DENY`. |
| `GET /api/health` | — | `{ app: "pi-compagnon", build, lastSeen }`. Sert aussi à la sonde de port. |
| `GET /api/stamp` | — | `{ stamp }` (mtime de `deck.json`), met à jour `lastSeen`. |
| `GET /api/state` | — | `{ stamp, mode, lives, progress, due, quizzes, lessons }`, sans `answerIndex` et sans verso de carte ; `reveal` seulement après un dernier essai correct. |
| `POST /api/grade` | `{ card_id, grade }` | `deck.gradeCard` ; notation côté serveur ; retourne `next_due`, `interval_days`. |
| `POST /api/answer` | `{ quiz_id, chosen_index }` | `deck.answerQuiz(..., source: "dashboard")` ; retourne le résultat complet, y compris la bonne réponse et l'explication **après** la réponse. |
| `POST /api/reveal` | `{ card_id }` | `{ card_id, back }` : verso d'une flashcard, uniquement sur action explicite ; 404 si la carte est inconnue. |

Erreurs : route inconnue → 404 ; JSON invalide ou entrée invalide → 400 ; Host non autorisé ou Origin cross-site → 403 ; corps > 1 Mo → socket détruit sans réponse. Aucune route ne mappe un chemin d'URL vers le système de fichiers : la traversée est un 404 fixe par construction. Chaque requête est dans un `try/catch`.

CSP de la page :

```text
default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline';
img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none';
frame-ancestors 'none'
```

`X-Frame-Options: DENY` est ajouté en défense en profondeur.

### 7.4 Anti-fuite des réponses

Invariants :

- `/api/state` ne contient **jamais** `answerIndex` : le pool de quiz est construit sans ce champ ;
- un quiz du pool expose `reveal: { answer, explanation }` uniquement lorsque son **dernier** essai est correct ; une mauvaise réponse laisse `reveal: null` et la question reste un vrai retry ;
- les quiz du Live (`lives[].quizzes`) ont `answered: null` avant toute tentative ; `correctIndex` et l'explication n'apparaissent qu'après une réponse ;
- les cartes dues dans `/api/state` ont `back: null` ; le verso n'est servi que par `POST /api/reveal`, après l'action « show answer » ;
- `POST /api/answer` est le seul endroit où la bonne réponse est renvoyée avec la notation, et seulement après avoir répondu ;
- le serveur n'écoute que `127.0.0.1` ; chaque requête vérifie `Host` (`127.0.0.1:<port>` ou `localhost:<port>`) et, pour un POST, l'origine doit avoir le même host que `Host` ;
- la page n'a aucune ressource externe (polices système, pas de CDN, pas de `eval`).

### 7.5 Tests du dashboard

`tests/server.test.ts` ouvre de vrais sockets, mais sur des **ports éphémères** obtenus par `listen(0)` puis relâchés, avec une page unique par test pour éviter la réutilisation d'un BUILD précédent. Les vecteurs couverts : coupure UTF-8 au milieu d'un corps, POST avorté, anti-fuite, CSP/clickjacking, Host/Origin, traversée 404, corps > 1 Mo, `start()` concurrent, réutilisation same-BUILD sur un port scanné, `stop()` pendant `start()`, variation du BUILD. `tests/dashboard-lifecycle.test.ts` simule `createDashboard`/`openBrowser` et couvre le cache, l'idempotence, `start` sans navigateur, `open`, l'auto-start silencieux, le mode `detached`, les erreurs et le cleanup.

## 8. Tableau des fichiers

| Fichier | Écrit par | Lu par |
|---|---|---|
| `.compagnon/profile.md` | le modèle/la skill d'onboarding ; `/compagnon pause\|resume` via `setLearningModeLine` | `profileIsActive`, le hook `context`, `/compagnon status`, le modèle via le pointeur |
| `.compagnon/project-map.md` | le modèle/la skill | le modèle via le pointeur |
| `.compagnon/progress.md` | le modèle/la skill pour le contenu sémantique ; `appendBuildLog` pour `## Build log` | le modèle via le pointeur ; `hasPendingDecision` pour `status` |
| `~/.compagnon/opencode/config.json` | `saveConfig`, appelé par `/compagnon level`, `/compagnon mode` et `/compagnon model` | `loadConfig` au setup ; le serveur dashboard lit `mode` à chaque `/api/state` |
| `~/.compagnon/opencode/deck.json` | outils `compagnon_*`, `flushCapture`, `takeUnreported` | outils, serveur dashboard, `dueReminder`, `writeConcepts`, `readShakyConcepts` en fallback |
| `~/.compagnon/opencode/concepts.json` | `writeConcepts` après un flush réussi | `readShakyConcepts` et `buildRestoreMessage` |
| `~/.compagnon/opencode/deck.json.bak[.N]` | `quarantineDeck` | sauvegarde manuelle éventuelle |
| `dashboard/dashboard.html` | le paquet (statique) | `readDashboardPage` et le serveur |

Notes :

- `deck.json.lock/` est un répertoire de verrou éphémère, créé puis supprimé par `withDeckLock`.
- `config.gate` existe dans le schéma mais le gate d'exécution est mémoire seule et par session ; `/compagnon gate` et `/compagnon ship` ne l'écrivent pas.
- Les autres notes optionnelles du projet restent la propriété du modèle.

## 9. Limites et précautions

- Le verrou du deck est consultatif : après 500 ms d'attente, l'écriture continue sans verrou. C'est un choix de disponibilité, pas une sérialisation stricte.
- `appendBuildLog` ne crée pas `progress.md` et n'écrit pas à travers un symlink ; un projet sans fichier de progression ne reçoit que les données du deck.
- Le build log ne conserve que les lignes `- ` de la section `## Build log` ; une sous-section à puces ou un contenu libre dans cette section peut être perdu lors du merge (les sections suivantes, elles, sont préservées).
- Le rapport `takeUnreported` est marqué puis livré dans le même `context` : un échec de push après marquage peut perdre le rapport.
- `config.dashboard` est lu au setup ; un changement de port nécessite un rechargement du plugin.
- Le port du dashboard n'est pas stable après un `stop()`/`start()` : utiliser l'URL notifiée.
- Une URL réutilisée (`detached`) n'est pas possédée : `stop()` la retire de la session courante mais ne ferme pas le serveur de l'autre session.
