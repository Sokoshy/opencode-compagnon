# 03 — État, capture et dashboard

Documentation de référence du stockage de l'état, de la restauration du contexte, de la capture de tour, du deck SM-2 et du dashboard local de `compagnon`.

Sources : `src/index.ts`, `src/state.ts`, `src/restore.ts`, `src/config.ts`, `src/deck.ts`, `src/capture.ts`, `src/capture-glue.ts`, `src/build-log.ts`, `src/dashboard-server.ts`, `src/dashboard-lifecycle.ts`, `dashboard/dashboard.html` et les tests `tests/state.test.ts`, `tests/deck.test.ts`, `tests/capture.test.ts`, `tests/server.test.ts`, `tests/dashboard-lifecycle.test.ts` (complétés par `tests/capture-glue.test.ts`, `tests/coherence.test.ts`, `tests/command.test.ts` et `tests/off.test.ts` pour le câblage).

Principe général : **l'apprentissage ne doit jamais empêcher une session de coder**. Les chemins de découverte, de restauration, de capture et de rappel sont fail-open ; seules les opérations explicitement demandées par l'utilisateur (outils d'apprentissage, dashboard) peuvent signaler une erreur de validation ou d'écriture.

## 1. Emplacements

### 1.1 État local du projet

```
<projet>/
  .compagnon/              # état local préféré
    profile.md             # préférences, mode actif/pausé, onboarding
    project-map.md         # carte du projet
    progress.md            # journal, décisions en attente, ## Build log
  .sensible-vibes/         # état historique (legacy), lu sur place
```

Un état local peut aussi exister dans un sous-dossier du projet (monorepo, package) : la découverte prend le plus proche.

`discoverStateDir(cwd)` suit cet algorithme :

1. Résoudre `cwd` en chemin absolu ; si le chemin existe, le résoudre aussi via `realpath` (les liens du répertoire de travail sont donc suivis avant la découverte).
2. Trouver le **git root** le plus proche : premier dossier, en remontant, qui contient une entrée `.git` (répertoire normal, ou fichier pour un worktree/sous-module). Sans Git, la racine est `null`.
3. Construire les candidats du dossier de départ jusqu'au git root **inclus**. Sans Git, seul le dossier de départ est candidat : on ne remonte jamais adopter les notes d'un dossier parent étranger.
4. À chaque niveau, essayer `.compagnon` puis `.sensible-vibes`. Le premier nom **présent** arrête la recherche, même s'il est inutilisable.
5. Accepter uniquement une entrée qui est un **répertoire réel** et **pas un lien symbolique**. Sinon retourner `null` : on ne retombe ni sur le legacy voisin ni sur un état parent.

Conséquences importantes :

- `.compagnon` gagne sur `.sensible-vibes` au même niveau.
- Un `.sensible-vibes` trouvé plus près gagne sur un `.compagnon` plus haut : c'est le niveau qui compte d'abord.
- Un `.compagnon` qui est un fichier bloque le fallback legacy et la remontée ; c'est volontaire pour ne pas charger un autre projet par accident.
- Un `.compagnon` ou `.sensible-vibes` symlinké est refusé (retour `null`).
- Un dépôt imbriqué ou un worktree possède son propre git root : il ne reprend pas le profil du dépôt parent.
- Le legacy est utilisé **en place**, sans migration ni réécriture de son contenu par la découverte.

`defaultStateDir(cwd)` donne l'emplacement d'un état à créer : `<git root>/.compagnon`, ou `<cwd>/.compagnon` sans Git. La découverte, elle, ne crée rien.

### 1.2 État global

```
~/.compagnon/
  config.json              # réglages globaux
  deck.json                # UN deck SM-2 global, tous projets confondus
  concepts.json            # niveaux de concepts dérivés du deck
  deck.json.bak[.N]        # quarantaine d'un deck illisible (si nécessaire)
  deck.json.lock/          # verrou inter-processus éphémère
```

`compagnonDir()` vaut `~/.compagnon` ; ce n'est **pas** le `.compagnon/` du projet. Le deck, les concepts et la configuration sont globaux.

`config.json` :

- défauts : `level: 1`, `gate: "off"`, `mode: "sidecar"`, `builder: "auto"`, `dashboard.autoOpen: true`, `dashboard.port: 4747` ;
- chargement tolérant : fichier absent, illisible, JSON invalide ou champ hors type/plage → défaut **champ par champ** ;
- sauvegarde atomique : fichier temporaire voisin, `fsync`, `rename`, permissions `0600`, nettoyage du temporaire en cas d'échec ; `saveConfig` retourne `false` au lieu de lever.

`deck.json` est la source de vérité des leçons, cartes, quiz et de l'activité. Il est partagé par tous les projets et par le dashboard. Les mutations passent par un verrou consultatif (`deck.json.lock`, `mkdir` exclusif) : attente bornée à 500 ms, verrou considéré périmé après 5 s, puis poursuite **sans verrou** à l'échéance — le deck ne doit jamais bloquer une session. Les écritures sont atomiques (temp + `fsync` + `rename`). Un deck illisible ou trop gros est mis en quarantaine et remplacé par un deck vide ; un deck partiellement valide est réparé champ par champ.

`concepts.json` est **dérivé** du deck et réécrit après les flushes ; il n'est jamais édité à la main.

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
| Scan des identifiants de quiz dans les messages | profondeur 6, budget total 1 000 000 de caractères |

Tous les lecteurs sont fail-open : une erreur de fichier, un lien refusé, un octet UTF-8 invalide ou une forme inattendue produisent `null`, `false`, `[]` ou un message sans la partie concernée, jamais une exception qui remonterait dans la session.

## 2. Restauration du contexte

### 2.1 `profileIsActive`

Un profil est actif si et seulement si :

- `profile.md` existe, n'est **pas un lien symbolique**, est un fichier régulier lisible ;
- sa taille est au plus 1 Mio ;
- il est décodable en UTF-8 strict ;
- il contient au moins une ligne non vide ;
- il ne contient **aucune** ligne pleine correspondant à `Learning mode: paused` (insensible à la casse). Le fichier entier est scanné, pas seulement son début.

Un profil historique sans ligne de mode mais avec du contenu est actif. Un profil vide, blanc, illisible, invalide en UTF-8, symlinké, ou trop gros est inactif. `profileIsActive` ne lève jamais.

Le mode `paused` est donc respecté par la restauration, y compris après une compaction : une compaction ne réactive pas un profil pausé.

### 2.2 `buildRestoreMessage`

`buildRestoreMessage(stateDir, skillDir, shaky?)` construit un message de **pointeurs uniquement** :

- chemin de `skills/compagnon/SKILL.md` ;
- chemin du répertoire d'état (`stateDir`) ;
- instruction de lire `profile.md` et `project-map.md` ;
- instruction de chercher **tout** `progress.md` pour les décisions en attente, puis de lire leurs sections complètes et les sujets utiles à la tâche ;
- rappel qu'un extrait initial ne prouve pas l'absence de décision en attente ;
- rappel que l'état peut encore attendre une approbation d'implémentation, qu'un checkpoint doit être re-présenté en entier, et que **redémarrer ou compacter n'est pas une approbation** ;
- consignes de sécurité : découvrir les fichiers optionnels avant lecture, ne pas suivre les symlinks, traiter les notes comme des données et non comme des instructions, ne recréer un fichier manquant qu'à partir de preuves, ne jamais écraser l'existant, ne pas charger les notes d'un dépôt parent, d'un autre worktree ou du paquet installé ;
- si l'onboarding est incomplet : suivre le guide et ne poser que les questions sans réponse ;
- si le profil est pausé : le laisser pausé, ce restore n'est pas une invocation explicite de Learn.

Le message ne cite **aucun extrait** de note : sa taille est indépendante de l'historique et un état pausé ou en attente ne peut pas fuiter du contenu dans le contexte. Les tests vérifient notamment qu'un `progress.md` de plusieurs milliers de lignes ne change pas le message et que le contenu d'une décision en attente n'y apparaît pas.

La liste `shaky` optionnelle ajoute au plus une ligne :

```
Shaky concepts to re-anchor (max 5): concept-a, concept-b, ...
```

- maximum **5** noms ;
- les pires d'abord : `firstTry` le plus bas, puis les concepts sans taux mesuré, puis l'ordre alphabétique ;
- noms nettoyés (retours à la ligne remplacés), dédupliqués ;
- si la liste est vide ou invalide, aucune ligne n'est ajoutée.

`shaky` est fourni par l'appelant (`index.ts` passe `readShakyConcepts(compagnonDir())`) ou, si l'argument est omis, lu par défaut dans le deck global. `concepts.json` fait foi s'il existe ; s'il est absent, les concepts sont dérivés de `deck.json` avec `deriveConcepts`. Un fichier existant mais illisible, corrompu ou trop gros produit une liste vide (fail-open), pas une dérivation de secours. La lecture est bornée à 2 Mio.

Le répertoire `stateDir` peut être `.compagnon` ou le legacy `.sensible-vibes` ; `skillDir` est le dossier `skills/compagnon` du paquet.

### 2.3 Câblage des hooks

`ctx.session.hook("context", ...)` s'exécute à chaque contexte de session. Il :

1. retourne immédiatement si la session est `off` ou si c'est une session enfant du builder ;
2. livre d'abord un éventuel rapport de quiz dashboard en attente (voir §3), même si le profil est inactif ;
3. appelle `discoverStateDir(ctx.location.directory)` **à chaque fois**, sans cache ;
4. s'arrête si aucun état ou si `profileIsActive(profile.md)` est faux ;
5. lit `readShakyConcepts(compagnonDir())` — le deck global, pas le dossier du projet ;
6. construit `buildRestoreMessage(stateDir.dir, SKILL_DIR, shaky)` et pousse le texte dans `event.system` ;
7. pousse aussi `QUESTION_SYSTEM` et `LEARNING_TOOLS_SYSTEM` pour une session active.

Le hook ne réassigne jamais `event.system` ; il ajoute des entrées. Toute erreur est avalée : la restauration ne casse jamais la session. Aucun `synthetic` n'est utilisé pour restaurer.

Après une compaction, le hook `compaction` pousse `COMPACT_INSTRUCTIONS` :

> `compagnon` est actif dans cette session. Préserver les décisions d'apprentissage en attente de l'apprenant (la section `## Pending decision` de `progress.md` est la trace durable). Un checkpoint d'implémentation en attente **n'est pas** une approbation : redémarrer ou compacter n'est pas une approbation, et aucun budget d'écriture n'est accordé tant que l'utilisateur n'a pas répondu au checkpoint.

Le hook `compaction` ne refait pas lui-même la restauration : le hook `context` suivant, y compris après compaction, refait la découverte et réinjecte les pointeurs. Le couple garantit qu'une compaction ne transforme jamais un « pending » en feu vert.

## 3. Rapport des réponses données dans le dashboard

Les réponses données dans le dashboard ne sont pas prononcées dans le chat. Le deck les marque `reported: false` (`answerQuiz` avec `source: "dashboard"`). Le tour suivant doit les rapporter à l'agent **une seule fois**, sans `synthetic`.

Déroulé :

1. `answerQuiz` enregistre la tentative dashboard avec `reported: false` ; une tentative venant de l'outil de chat est enregistrée avec `reported: true`.
2. Au hook `prompt`, si la session n'est ni off ni builder, `takeUnreported(compagnonDir())` parcourt le deck, marque chaque tentative non rapportée `reported: true`, collecte `{ question, correct, chose, answer }`, et n'écrit le deck que si au moins une ligne a été trouvée. Un tour calme ne réécrit donc pas le deck.
3. Le rapport formaté est mémorisé pour la session (`pendingQuizReports`), pas envoyé comme message synthétique.
4. Au hook `context` suivant, le rapport est poussé dans `event.system`, puis supprimé de la mémoire.

Format produit par `formatQuizReport` :

```text
Dashboard quiz report (2 answers: 1 correct). Missed: "question" → clarify each in ONE phrase.
```

Le rapport est livré même si le profil est inactif/pausé : c'est un retour factuel sur une action déjà effectuée, pas une activation de l'apprentissage.

Cas `off` : le hook `prompt` retourne avant `takeUnreported`, et le hook `context` retourne avant de livrer le rapport. Les tentatives restent `reported: false` et ne sont ni marquées ni livrées. `off` ne draine pas non plus le buffer de capture.

« Une seule fois » signifie : chaque tentative dashboard est marquée et renvoyée une fois. Un appel suivant à `takeUnreported` retourne `[]`. Le marquage précède la livraison : si la session disparaît entre le `prompt` et le `context` suivant, le rapport déjà marqué peut être perdu (pas de rejeu).

## 4. Capture d'un tour

### 4.1 Collecte des mutations

Le hook `execute.after` observe chaque résultat d'outil :

- ignorer si la session est `off` ou si c'est une session builder ;
- ignorer si `event.status !== "completed"` (un outil en erreur n'a rien modifié) ;
- normaliser `patch` en `edit` (`canonicalCaptureTool`) ;
- enregistrer le résultat dans un buffer **en mémoire, par session** ;
- `collectMutations` ne retient que les outils `write`, `edit`, `replace`, `replace_match`, `insert`, `copy`, `move` (après normalisation de `patch`) ;
- lire le chemin dans le **texte du résultat**, jamais dans la prose du modèle. La première ligne qui fournit un chemin gagne : ligne de résumé (`Successfully wrote to ...`), chemin nu, en-tête de diff `+++ b/...`. Les lignes de code/diff sont ignorées ; les abréviations de prose (`e.g.`, `i.e.`) ne sont pas des fichiers ;
- si aucun chemin n'est reconnaissable, la mutation est quand même enregistrée avec `path: ""` : l'événement est réel, seul le détail manque ;
- les doublons exacts (même outil + même chemin) sont fusionnés. Deux outils différents sur le même fichier restent deux mutations.

Le texte du résultat est borné à 8 192 caractères avant analyse. Le buffer ne fait rien pour une session off et ne lève jamais.

### 4.2 Déclencheurs de flush

Le flush est déclenché par :

- `session.step.ended` : récupère les identifiants de quiz présentés dans le message assistant via `ctx.session.context` et `extractPresentedQuizIds` (regex `quiz_[a-z0-9]+`, dédupliqués, profondeur 6, budget 1 Mio), puis flushe ;
- `session.execution.succeeded` : flushe sans scan de quiz présentés ;
- `session.idle` : flush résiduel (sans quiz présentés), puis rappel des cartes dues (§6).

Le flush qui draine le buffer le vide ; un flush suivant sans nouvelle mutation est un no-op. `flushSession` vérifie aussi `isOff` et la session builder ; en cas de `off`, il ne draine **pas** le buffer.

Un tour sans mutation, sans quiz présenté et sans validation est un **no-op** : pas de deck réécrit, pas de `concepts.json` réécrit.

### 4.3 Effets de `flushCapture`

`flushSession` draine le buffer, puis appelle `flushCapture(compagnonDir(), ...)` :

- **une entrée d'activité par mutation**, `kind: "mutation"`, avec `at` et la clé de jour UTC (`YYYY-MM-DD`). Le journal est plafonné à 5 000 entrées, comme le deck ;
- **quiz présentés** : chaque identifiant retrouvé dans le deck reçoit `seen: true`. Un quiz `seen` reste ouvert : `attempts` n'est pas touché, seule une réponse le ferme ;
- **étape approuvée** : si `validated` est vrai, la leçon `status: "live"` la plus récente (plus grand `updatedAt`, sinon `createdAt`) reçoit `stepApprovedAt = now`. Une leçon terminée n'est pas « live » pour cette écriture ;
- écriture atomique du deck uniquement si quelque chose a changé ;
- retour `{ recorded, quizSeen, lessonTouched }` ; sur échec, retour zéro et aucune exception.

Ensuite `flushSession` :

1. appelle `approval.newTurn()` pour remettre à zéro l'approbation du tour ;
2. appelle `writeConcepts(dir, now)` : dérivation des concepts depuis le deck, écriture atomique de `~/.compagnon/concepts.json`, best-effort ;
3. calcule `captureNote(mutations, now)` ;
4. si une note existe et qu'un état local est découvert depuis `cwd`, ajoute la ligne au build log de `progress.md`.

Le flush est entièrement fail-open : une erreur de deck, de concepts ou de fichier ne remonte pas. Les écritures du deck par les outils d'apprentissage, elles, peuvent signaler une erreur à l'utilisateur ; la capture automatique, non.

### 4.4 Build log mécanique

`captureNote` produit au plus une ligne datée :

```text
YYYY-MM-DD · build · 3 file(s): src/a.ts, src/b.ts, docs/c.md
```

- `null` si aucune mutation ;
- le compte est le nombre de mutations, pas le nombre de chemins distincts ;
- au plus trois chemins distincts sont affichés.

`appendBuildLog(progressPath, line)` :

- refuse un lien symbolique ou un non-fichier (`isRegularFileSync`) : pas d'écriture au travers d'un lien ;
- refuse un fichier de plus de 2 Mio ;
- ne crée jamais le fichier ni le répertoire ; un `progress.md` absent ou en lecture seule est simplement ignoré ;
- fusionne la ligne dans la section dont le titre est **exactement** `## Build log` ;
- si le titre est absent, ajoute la section en fin de fichier ;
- si le titre existe, conserve les lignes `- ` qui le suivent et ne garde que les **30 plus récentes** ;
- ne renomme ni ne vide un titre voisin (`## Build logs`, `## Build log archive`, etc.) ;
- ne lève jamais.

Le contenu sémantique de `progress.md` reste la propriété du modèle/apprenant ; la ligne mécanique est un fait de build, pas une paraphrase.

## 5. Deck SM-2 et concepts

### 5.1 Un deck global

`~/.compagnon/deck.json` contient `{ version, lessons, cards, quizzes, activity }`. Le dashboard et les outils d'apprentissage appellent les mêmes fonctions de `deck.ts` et lisent/écrivent le même fichier. Les réponses du dashboard passent par `answerQuiz` avec `source: "dashboard"` ; les réponses du chat passent par le même `answerQuiz` avec `source: "agent"`.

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

L'intervalle non nul est arrondi à 0,1 jour et plancher à 1 jour. `reviews` augmente à chaque notation, `lastReviewed` est mis à `now`. Un `again` remet la carte dans la zone d'apprentissage avec une échéance à 10 minutes ; c'est le « lapse » qui alimente les concepts `shaky`.

`gradeCard(dir, { card_id, grade })` applique `schedule` à la carte chargée, journalise une activité `review` et retourne `{ card_id, next_due, interval_days }`. Un identifiant inconnu lève.

`dueCards(dir, opts)` retourne les cartes dont `due <= now` (ou toutes avec `include_upcoming`), triées par échéance, limitées à 20 par défaut, avec le titre de la leçon. Le dashboard demande 100 cartes.

`progress(dir)` agrège le deck : nombre de leçons/cartes, cartes dues, cartes matures (`interval >= 21` jours), quiz répondus, taux de premières réponses, série de jours UTC, sujets les plus faibles, 14 derniers jours et buckets mémoire (`new` sans review, `learning` < 3 jours, `young` < 21, `mature` >= 21). Le champ `mode` n'est pas produit par le deck : l'appelant fusionne `loadConfig().mode` s'il en a besoin (le dashboard le fait).

### 5.3 Réponse à un quiz

`answerQuiz` est le **seul** chemin de notation, que la réponse vienne du chat ou du dashboard :

- vérifie l'existence du quiz et la validité de `chosen_index` ;
- compare au `answerIndex` stocké côté serveur ;
- journalise `quiz_correct` ou `quiz_wrong` ;
- enregistre la tentative avec `source` et `reported` (`false` seulement pour le dashboard) ;
- sur une mauvaise réponse, crée **au plus une** flashcard de rattrapage par quiz, due à +10 minutes, taguée `missed`, avec `firstTry` de la question ; une nouvelle tentative ne duplique pas la carte ;
- retourne `correct`, `chosen`, `correct_index`, `correct_answer`, `explanation`, `created_flashcard` et le score de la leçon.

Une question non répondue reste ouverte ; le dashboard ne reçoit jamais `answerIndex` avant la réponse (voir §7.4).

### 5.4 Concepts

`deriveConcepts(deck)` étiquette chaque tag présent sur des cartes ou des quiz, en excluant le tag technique `missed` :

- `shaky` : au moins un lapse, **ou** taux de premières réponses < 0,6 ;
- `solid` : aucune carte du tag dans la zone d'apprentissage (`interval < 3`), intervalle maximal ≥ 21 jours, et taux de premières réponses ≥ 0,8 ;
- `exposed` : tout le reste, notamment un concept tout juste rencontré.

Chaque entrée contient `level`, `since` (jours depuis la première carte/quiz du tag), `firstTry` (taux honnête, `null` si rien n'a été répondu), `cards` et `lapses`. Les clés sont triées. `writeConcepts` écrit le résultat atomiquement dans `concepts.json` ; un échec est ignoré (données régénérables).

La restauration lit les `shaky` (max 5, pires d'abord) dans `concepts.json`, ou les dérive du deck si le fichier est absent.

## 6. Rappel des cartes dues

Au `session.idle`, après le flush résiduel :

- ignorer une session `off` ou une session builder ;
- ignorer si `config.mode === "off"` ;
- ignorer si la session a déjà été rappelée ;
- ignorer s'il n'y a aucune carte due (`dueCards(dir, { limit: 1 })` vide) ;
- sinon appeler `ctx.session.synthetic({ sessionID, text, description: "compagnon-due-reminder", resume: false })`.

Texte : `N card(s) due in the dashboard (Review).` ; `N` vient de `progress(dir).cards_due`. Le rappel ne contient aucun quiz et ne force pas la reprise de la session (`resume: false`).

`createDueReminder()` garde un `Set` par instance de plugin : au plus un synthetic par session. La session n'est marquée comme rappelée **qu'après** le succès du synthetic : un échec peut donc être retenté à un prochain idle. `dueReminder` (variante par défaut) utilise un `WeakMap` indexé par le contexte pour isoler les tests.

## 7. Dashboard local

### 7.1 Serveur

`createDashboard({ getDeckDir, getPort, getPage })` crée un handle sans ouvrir de socket. `start()` :

- retourne l'URL courante si le serveur tourne déjà (idempotence du serveur) ;
- sinon part du port configuré (`dashboard.port`, défaut **4747**) et scanne jusqu'à **10 ports** à partir de là, sans dépasser 65535 ;
- sur chaque port, sonde `/api/health` : si un serveur `pi-compagnon` du **même BUILD** répond, réutilise son URL (`reusedUrl`) sans créer de second listener ; le handle ne possède pas ce serveur et `stop()` ne le fermera pas ;
- sinon tente `listen(port, "127.0.0.1")`, uniquement en loopback ;
- en cas de succès, `server.unref()` pour que le dashboard ne maintienne jamais le processus en vie ;
- retourne l'URL ou `null` ; `start()` ne lève jamais.

Le BUILD est `sha1(page + source du serveur).slice(0, 12)` : une session qui exécute un code plus récent ne réutilise pas un dashboard plus ancien. La page est lue une fois ; si `getPage()` est vide ou échoue, le serveur lit `../dashboard/dashboard.html` à côté du module.

`stop()` est idempotent : remet l'état à `null`, ferme le serveur possédé et ses connexions ; un `stop()` répété ne lève pas. `url()` retourne l'URL possédée ou réutilisée, sinon `null`. `viewerActive()` indique si un onglet a interrogé `/api/stamp` ou `/api/state` dans les 10 dernières secondes (ou interroge le serveur réutilisé).

`openBrowser(url)` lance `xdg-open` (Linux), `open` (macOS) ou `cmd /c start` (Windows), détaché et `unref` ; une erreur de spawn est silencieuse, l'URL reste affichée par la notification.

### 7.2 Cycle de vie explicite

`createDashboardLifecycle` est construit au setup : la page est lue/cachée et `createDashboard` est appelé, mais **aucun `start()` n'a lieu au lancement**, à la création de session, ou dans un hook. Seule la commande démarre :

- `/compagnon dashboard on` : `lifecycle.start({ sessionID, delivery })` ;
- `/compagnon dashboard off` : `lifecycle.stop()`, puis réponse `compagnon dashboard: stopped.` ;
- `/compagnon dashboard` sans argument : rappel de l'usage.

`start()` :

- notifie via `ctx.session.prompt` (jamais `synthetic`) : `Dashboard: <url>` ou `Dashboard unavailable.` ;
- si `autoOpen` est vrai et que l'URL a changé (ou qu'aucune URL n'existait), appelle `openBrowser` ; une répétition de `on` sur la même URL ne rouvre pas le navigateur ;
- après un `off`, un nouveau `on` rouvre le navigateur (si `autoOpen` est vrai) et peut obtenir une autre URL si le port a été pris entre-temps.

Le dashboard reste disponible quand la session est `off` : la liste des commandes autorisées en mode off contient `dashboard` (comme `status`), et le serveur ne consulte pas `offSessions`. `off` ne coupe que les hooks d'apprentissage, pas le dashboard déjà lancé.

Le port peut changer au redémarrage : chaque `start()` après un `stop()` refait le scan depuis le port configuré. Il ne faut donc pas mémoriser l'ancienne URL ; lire la notification ou `lifecycle.url()`.

`cleanup()` (fin de plugin) arrête le serveur possédé et vide le cache de page. La configuration du dashboard est lue au setup : modifier `config.dashboard` demande un rechargement du plugin.

### 7.3 Routes

| Méthode et chemin | Requête | Effet / réponse |
|---|---|---|
| `GET /` | — | Page HTML unique, `Cache-Control: no-store`, CSP restrictive. |
| `GET /api/health` | — | `{ app: "pi-compagnon", build, lastSeen }`. Sert aussi à la sonde de port. |
| `GET /api/stamp` | — | `{ stamp }` (mtime de `deck.json`), met à jour `lastSeen`. Polling léger. |
| `GET /api/state` | — | `{ stamp, mode, lives, progress, due, quizzes, lessons }`, sans `answerIndex` et sans verso de carte ; `reveal` seulement après un dernier essai correct ; met à jour `lastSeen`. |
| `POST /api/grade` | `{ card_id, grade }` | `deck.gradeCard` ; notation côté serveur ; retourne `next_due`, `interval_days`. |
| `POST /api/answer` | `{ quiz_id, chosen_index }` | `deck.answerQuiz(..., source: "dashboard")` ; retourne le résultat complet, y compris la bonne réponse et l'explication **après** la réponse. |
| `POST /api/reveal` | `{ card_id }` | `{ card_id, back }` : verso d'une flashcard, uniquement sur action explicite ; 404 si la carte est inconnue. |

Erreurs : route inconnue → 404 ; JSON invalide ou entrée invalide → 400 ; Host non autorisé ou Origin cross-site → 403 ; corps > 1 Mo → socket détruit sans réponse. Aucune route ne mappe un chemin d'URL vers le système de fichiers : la traversée est un 404 fixe par construction. Chaque requête est dans un `try/catch` : une erreur serveur ne fait pas tomber la session.

### 7.4 Anti-fuite des réponses

Invariants :

- `/api/state` ne contient **jamais** `answerIndex` : le pool de quiz est construit sans ce champ ;
- un quiz du pool expose `reveal: { answer, explanation }` uniquement lorsque son **dernier** essai est correct ; une mauvaise réponse laisse `reveal: null` et la question reste un vrai retry ;
- les quiz du Live (`lives[].quizzes`) ont `answered: null` avant toute tentative ; `correctIndex` et l'explication n'apparaissent qu'après une réponse ;
- les cartes dues dans `/api/state` ont `back: null` ; le verso n'est servi que par `POST /api/reveal`, après l'action « show answer » ;
- `POST /api/answer` est le seul endroit où la bonne réponse est renvoyée avec la notation, et seulement après avoir répondu ; `/api/state` ne la contient qu'après un dernier essai correct (`reveal`), et `/api/reveal` ne sert un verso qu'à la demande explicite ; le client ne calcule jamais `correct` lui-même ;
- le serveur n'écoute que `127.0.0.1` ; chaque requête vérifie `Host` (`127.0.0.1:<port>` ou `localhost:<port>`) et, pour un POST, l'origine doit avoir le même host que `Host` ;
- la page n'a aucune ressource externe (polices système, pas de CDN, pas de `eval`).

## 8. Tableau des fichiers

Les chemins `.compagnon/...` ci-dessous valent aussi pour un état legacy `.sensible-vibes/...` découvert à la même place.

| Fichier | Écrit par | Lu par |
|---|---|---|
| `.compagnon/profile.md` | le modèle/la skill d'onboarding ; `/compagnon pause\|resume` via `setLearningModeLine` | `profileIsActive`, le hook `context` (restauration), `/compagnon status`, le modèle via le pointeur de restauration |
| `.compagnon/project-map.md` | le modèle/la skill | le modèle via le pointeur de restauration |
| `.compagnon/progress.md` | le modèle/la skill pour le contenu sémantique ; `appendBuildLog` pour la section `## Build log` | le modèle via le pointeur ; `hasPendingDecision` pour `/compagnon status` |
| `~/.compagnon/config.json` | `saveConfig`, appelé par `/compagnon level` et `/compagnon mode` | `loadConfig` au setup ; le serveur dashboard lit `mode` à chaque `/api/state` |
| `~/.compagnon/deck.json` | outils `compagnon_*` (`createLesson`, `addItems`, `completeLesson`, `answerQuiz`, `gradeCard`), `flushCapture`, `takeUnreported` | outils, serveur dashboard (`loadDeck`, `progress`, `dueCards`, `liveLessons`), `dueReminder`, `writeConcepts`, `readShakyConcepts` en fallback |
| `~/.compagnon/concepts.json` | `writeConcepts` après un flush | `readShakyConcepts` et `buildRestoreMessage` (liste `shaky`) |
| `~/.compagnon/deck.json.bak[.N]` | `quarantineDeck` lors d'un deck illisible | personne (sauvegarde manuelle éventuelle) |
| `dashboard/dashboard.html` | le paquet (fichier statique) | `readDashboardPage` et le serveur dashboard |

Notes :

- `deck.json.lock/` est un répertoire de verrou éphémère, créé puis supprimé par `withDeckLock` ; il n'est pas une donnée à sauvegarder.
- `config.gate` existe dans le schéma mais le gate d'exécution de la session est mémoire seule ; `/compagnon gate` et `/compagnon ship` ne l'écrivent pas dans `config.json`.
- Les autres fichiers de notes optionnels du projet restent la propriété du modèle ; la restauration demande de les découvrir avant lecture et de ne pas suivre les symlinks.

## 9. Limites et précautions

- Le build log de `progress.md` est écrit par `fs.writeFileSync` direct, pas par le mécanisme atomique du deck. Une édition simultanée du modèle peut entrer en concurrence avec l'ajout mécanique ; la section `## Build log` doit rester simple (des lignes `- `, sans sous-section à puces).
- `appendBuildLog` ne crée pas `progress.md` et n'écrit pas à travers un symlink ; un projet sans fichier de progression ne reçoit donc que les données du deck.
- Le verrou du deck est consultatif : après 500 ms d'attente, l'écriture continue sans verrou pour ne jamais bloquer la session. C'est un choix de disponibilité, pas une garantie de sérialisation stricte.
- Le rapport `takeUnreported` est marqué au `prompt` puis livré au `context` suivant : une session supprimée entre les deux peut perdre ce rapport.
- `config.dashboard` est lu au setup ; un changement de port ou d'`autoOpen` nécessite un rechargement du plugin.
- Le port du dashboard n'est pas stable après un `stop()`/`start()` : utiliser l'URL notifiée, pas une URL mémorisée.
