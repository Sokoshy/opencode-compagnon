# 02 — Commande `/compagnon`, outils d'apprentissage et `question`

Cette page décrit le contrat observable de la commande `/compagnon`, des trois outils `compagnon_*` et du checkpoint d'implémentation basé sur l'outil natif `question`. Elle suit le code de `src/index.ts`, `src/learning.ts`, `src/question.ts`, `src/gate.ts`, `skills/compagnon/behavior.md` et les tests `tests/command.test.ts`, `tests/tools.test.ts`, `tests/question.test.ts`. En cas d'écart, le code fait foi.

Renvois : [01-architecture.md](01-architecture.md) pour le découpage des modules, [03-state-capture-dashboard.md](03-state-capture-dashboard.md) pour l'état, la capture et le dashboard, [04-gate-builder-security.md](04-gate-builder-security.md) pour le gate, le builder et le shape-check.

## 1. La commande `/compagnon`

La commande est enregistrée une fois par `ctx.command.transform`, avec :

- nom : `compagnon` ;
- description : `Compagnon OpenCode V2` ;
- exécution : `execute({ sessionID, prompt, delivery })`.

Elle est toujours enregistrée, même quand la session est « off ». La sous-commande est le premier mot de `prompt.text`, trimé et mis en minuscules ; les autres mots sont passés aux handlers. Les réponses utilisent `ctx.session.prompt({ sessionID, text, delivery })` : le `delivery` d'origine est conservé. Aucun handler n'utilise `ctx.ui`, et une exception interne est avalée pour ne jamais casser la session.

### 1.1 Tableau des sous-commandes

| Forme | Effet | Persistance | Session off |
|---|---|---|---|
| `/compagnon` | Aucun effet, aucune réponse (no-op silencieux). | Aucune. | Autorisé mais silencieux. |
| `/compagnon learn [texte]` | Renvoie un prompt dans la même session avec le texte situé après `learn`, les `files`/`agents`/`skills` d'origine, et le skill `compagnon` ajouté s'il manque. | Aucune écriture par la commande ; l'agent peut ensuite écrire `.compagnon/`. | Ignoré silencieusement. |
| `/compagnon status` | Répond avec gate, budget, ship restant, URL dashboard, état découvert, profil actif/inactif, décision pendante, mode et niveau. | Lecture seule. | Fonctionne ; la réponse commence par `session off (memory only) — /compagnon on to resume; `. |
| `/compagnon gate on\|off` | Arme ou désarme le gate de permissions en mémoire. | Mémoire seulement (`gateState`) ; `config.json` n'est pas modifié. | Ignoré silencieusement. |
| `/compagnon level 0..5` | Change le niveau du dial et synchronise le mode. | `~/.compagnon/config.json` (`level`), sauvegarde atomique. | Ignoré silencieusement. |
| `/compagnon mode sidecar\|inline\|light\|off` | Change le mode et synchronise le niveau. | `~/.compagnon/config.json` (`mode`), sauvegarde atomique. | Ignoré silencieusement. |
| `/compagnon ship [minutes] <raison>` | Désarme temporairement le gate pendant `minutes` (défaut 10) avec une raison obligatoire. | Mémoire seulement (`shipUntil`, `shipReason`). | Ignoré silencieusement. |
| `/compagnon pause` | Écrit `Learning mode: paused` dans le `profile.md` du projet. | Projet : `.compagnon/profile.md`. | Ignoré silencieusement. |
| `/compagnon resume` | Écrit `Learning mode: active`, puis envoie un rappel synthétique pour re-présenter un checkpoint en attente. | Projet : `.compagnon/profile.md` ; le rappel est un `ctx.session.synthetic` de description `compagnon-resume`. | Ignoré silencieusement. |
| `/compagnon reset` | Prévisualise les notes à réinitialiser et affiche une empreinte ; ne touche à rien. | Aucune écriture (lecture seule). | Ignoré silencieusement. |
| `/compagnon reset <empreinte>` | Vérifie l'empreinte, sauvegarde puis remplace `profile.md`, `progress.md`, `project-map.md`. | Projet : notes + `backups/reset-<ISO>-<rand>/`. | Ignoré silencieusement. |
| `/compagnon dashboard on\|off` | Démarre ou arrête le dashboard HTTP local. | URL et serveur en mémoire ; `config.dashboard.port`/`autoOpen` sont lus au setup. | Fonctionne (y compris `off`). |
| `/compagnon off` | Coupe l'apprentissage pour cette session : hooks, tools, gate, builder. | Mémoire seulement (`offSessions`) ; le disque n'est pas touché. | Idempotent. |
| `/compagnon on` | Réactive l'apprentissage pour cette session. | Mémoire seulement. | Fonctionne. |

Le filtre « off » est appliqué avant tout handler. La liste autorisée en off est exactement : `""` (sans argument), `off`, `on`, `status`, `dashboard`. Toute autre sous-commande est ignorée sans message d'erreur, y compris `gate`, `level`, `mode`, `ship`, `pause`, `resume`, `reset` et `learn`. Les sous-commandes interdites ne produisent donc ni effet ni réponse d'usage.

### 1.2 Détail par sous-commande

#### Sans argument

`/compagnon` ne montre ni aide ni statut : aucun handler ne correspond et la commande se termine sans réponse. C'est un no-op, pas un alias de `status`.

#### `learn`

`/compagnon learn hooks` envoie `hooks` comme texte. Le premier mot `learn` est retiré ; les pièces jointes (`files`, `agents`) et les skills existants sont conservés, et `compagnon` est ajouté à la fin de la liste des skills s'il n'y est pas déjà. Sans texte après `learn`, le texte original (`learn`) est renvoyé. La commande ne modifie aucun état elle-même.

#### `status`

La réponse contient, dans cet ordre :

- le préfixe off éventuel ;
- `gate on|off` et `budget <n>/10` ;
- `ship none` ou `ship <minutes> min (<raison>)` ;
- `dashboard off` ou `dashboard active at <url>` ;
- `state <dir|none> (active|inactive)`, `pending no` ou `pending yes (pending decision)` ;
- `mode <mode>`, `level <n> (<nom>)`.

Le répertoire d'état est découvert à chaque appel par `discoverStateDir(ctx.location.directory)`. Le profil est actif si `profileIsActive` accepte le fichier ; une décision est pendante si `progress.md` contient une ligne de titre `##` commençant par `Pending` (insensible à la casse), par exemple `## Pending decision`.

#### `gate on|off`

Valeurs acceptées : `on` et `off`, insensibles à la casse. Toute autre valeur répond :

```text
compagnon gate: usage — /compagnon gate on|off.
```

Le gate démarre toujours désarmé au setup (`createGateState(false)`), même si `config.json` contient `"gate": "on"` : ce champ n'est pas lu pour armer le gate. `gate` ne persiste rien. Une session off ignore la commande.

#### `level 0..5`

Valeur valide : entier de 0 à 5. Toute autre valeur (vide, texte, `1.5`, `6`) répond :

```text
compagnon level: usage — /compagnon level 0..5.
```

La commande met à jour `config.level`, synchronise la paire niveau/mode, puis sauvegarde `config.json`. La synchronisation ne touche ni pause/resume ni le gate :

- niveau 0 → mode `off` ;
- niveau > 0 avec mode `off` → mode `sidecar`.

Noms et sens du dial :

| Niveau | Nom | Sens (documenté dans `dial.ts`) |
|---|---|---|
| 0 | `off` | Apprentissage désactivé, aucun checkpoint ; équivalent de `mode off`. |
| 1 | `ai-writes-validated` | L'IA écrit tout ; l'humain conçoit et valide chaque étape. |
| 2 | `ai-writes-with-gaps` | L'IA écrit tout avec des trous `À COMPLÉTER (à toi)`. |
| 3 | `skeletons` | L'IA écrit squelettes, signatures et config, jamais les corps. |
| 4 | `hints-and-examples` | L'IA écrit des hints et de courts exemples (≤ 8 lignes). |
| 5 | `human-writes-all` | L'IA n'écrit pas de code (questions, review, hints). |

Dans ce port, le niveau n'est pas injecté dans le contexte du modèle et ne coupe pas les hooks d'apprentissage. Les seuls effets mécaniques constatés sont : `/compagnon level 0` force `mode off` (donc coupe le rappel de cartes dues), et le gate lit le niveau ≥ 3 pour son shape-check. Le reste décrit l'intention du dial ; ce n'est pas une barrière runtime.

#### `mode sidecar|inline|light|off`

Valeurs acceptées : `sidecar`, `inline`, `light`, `off`. Toute autre valeur répond :

```text
compagnon mode: usage — /compagnon mode sidecar|inline|light|off.
```

La commande met à jour `config.mode`, synchronise la paire niveau/mode, puis sauvegarde `config.json` :

- mode `off` → niveau 0 ;
- mode enseignant (`sidecar`, `inline`, `light`) avec niveau 0 → niveau 1.

Le mode est persisté et affiché par le dashboard. Dans le code actuel, `sidecar`, `inline` et `light` ne changent pas le comportement du plugin ; `off` est lu par le rappel de cartes dues (`capture-glue.ts`) et coupe ce rappel. `mode off` n'est pas `/compagnon off` : il ne coupe ni les hooks, ni les tools, ni le gate de la session.

#### `ship [minutes] <raison>`

La raison est obligatoire. Si le premier argument correspond à `^\d+(?:\.\d+)?$`, il devient la durée ; sinon la durée vaut 10 minutes et le premier argument fait partie de la raison. Exemples :

- `/compagnon ship 5 hotfix` → 5 minutes, raison `hotfix` ;
- `/compagnon ship hotfix` → 10 minutes, raison `hotfix` ;
- `/compagnon ship 5` → erreur d'usage, car la raison est vide.

Sans raison :

```text
compagnon ship: usage — /compagnon ship [minutes] <reason> (reason required).
```

`ship` ne change pas `enabled` : il désarme temporairement les refus du gate, il ne l'arme pas. La raison et l'échéance restent en mémoire. `gate.ts` borne la durée réelle à 24 h et retombe sur 10 minutes si la valeur reçue n'est pas strictement positive ; la réponse de la commande affiche la valeur demandée, pas la valeur après bornage (voir §6).

#### `pause` et `resume`

Les deux commandes cherchent le `profile.md` du projet via `discoverStateDir`. Sans répertoire d'état ou sans `profile.md`, elles répondent :

```text
No learner profile in this project — run /compagnon learn first.
```

Sinon, `setLearningModeLine` remplace ou insère une ligne `Learning mode: paused|active`. Si l'écriture échoue (fichier non régulier, trop gros, erreur d'écriture) :

```text
Could not update profile.md.
```

`pause` répond que les checkpoints sont arrêtés et que notes/deck sont conservés. `resume` répond que le mode est actif, puis envoie un `ctx.session.synthetic` demandant de relire `progress.md` et de re-présenter le checkpoint en attente. Ce rappel synthétique n'est pas une approbation : pause et resume ne touchent ni le gate ni le budget. `pause` ne désinstalle pas les tools et n'empêche pas un appel direct à `compagnon_*` ; elle rend le profil inactif pour la restauration et le contexte.

#### `reset`

`reset` n'utilise jamais `ctx.ui`. Il s'appuie uniquement sur `resetSnapshot` / `resetNotes` de `src/reset.ts` et répond via `ctx.session.prompt`.

Sans argument, `resetSnapshot(ctx.location.directory)` :

1. découvre le répertoire d'état ;
2. lit les trois notes (`profile.md`, `progress.md`, `project-map.md`) ;
3. calcule une empreinte SHA-256 qui lie l'identité du répertoire, la présence et le contenu des notes ;
4. répond avec la liste des fichiers et l'empreinte complète, sans écrire :

```text
Reset preview: profile.md, progress.md. Nothing was touched. To confirm, run /compagnon reset <empreinte>.
```

S'il n'y a aucune note ou aucun état :

```text
No learning notes to reset in this project.
```

Avec `<empreinte>`, `resetNotes` vérifie d'abord que l'empreinte correspond encore à l'état courant :

- `done` → notes remplacées, sauvegarde complète dans `<state>/backups/reset-<ISO>-<rand>/`, réponse `Learning notes reset. Backup: <dir>.` ;
- `stale` → `notes changed; preview and confirm again; nothing reset.` ;
- `no_notes` → aucune note ;
- `failed` → message d'échec et chemin de sauvegarde s'il existe ;
- `preview` (cas résiduel) → affiche la preview sans écrire.

Une empreinte d'un autre projet ou d'un état modifié est refusée avant toute écriture. Le deck global `~/.compagnon/` n'est pas touché ; seules les trois notes du projet le sont, et les liens symboliques ne sont pas suivis.

#### `dashboard on|off`

`dashboard on` démarre le serveur loopback via `createDashboardLifecycle.start({ sessionID, delivery })`. Le lifecycle notifie :

```text
Dashboard: <url>
```

ou, en cas d'échec :

```text
Dashboard unavailable.
```

Il peut aussi ouvrir le navigateur si `config.dashboard.autoOpen` est vrai et si l'URL a changé. `dashboard off` arrête le serveur et répond :

```text
compagnon dashboard: stopped.
```

Sans argument valide :

```text
compagnon dashboard: usage — /compagnon dashboard on|off.
```

Le dashboard reste disponible quand la session est off. Il n'est jamais démarré au setup ni à la création d'une session. `config.dashboard.port` et `autoOpen` sont lus une fois au setup ; modifier `config.json` à la main demande un `/reload`.

#### `off` et `on`

`off` est total et memory-only :

- ajoute `sessionID` à `offSessions` ;
- vide le buffer de capture de la session ;
- supprime les rapports de quiz en attente et la dernière question mémorisée ;
- annule un builder actif (interruption et suppression de l'enfant) sans rapport ;
- ne touche pas au disque, au dashboard, au deck ni aux notes.

`on` retire seulement `sessionID` de `offSessions`. Aucun des deux ne répond. L'état off n'est pas persisté : un nouveau `setup` (redémarrage, `/reload`) repart avec toutes les sessions actives. Un `off` répété est sans effet supplémentaire.

## 2. Outils d'apprentissage

`registerLearningTools(ctx.tool, isOff, ctx.location.directory)` enregistre exactement trois tools :

| Tool | Rôle |
|---|---|
| `compagnon_lesson` | Ouvrir (`create`) ou fermer (`complete`) une leçon sur le deck partagé. |
| `compagnon_items` | Ajouter notes, quiz, flashcards et changements à une leçon live. |
| `compagnon_answer` | Faire corriger un quiz ou planifier une flashcard par le deck. |

Caractéristiques communes :

- `input.type: "object"` et `additionalProperties: false` pour les trois schémas ;
- résultat structurel `{ content, metadata? }`, où `content` est `[{ type: "text", text }]` ;
- `metadata` porte les identifiants et les compteurs ; il n'y a **pas** de `details`, pas de `isError`, et aucune exception ne remonte ;
- toute erreur (deck, entrée inconnue, identifiant absent) est convertie en texte doux dans `content` ;
- si la session est off, le tool renvoie `compagnon off for this session.` sans metadata et sans écrire sur le disque ;
- l'enregistrement reste global : le filtre off est évalué à chaque exécution avec `context.sessionID`.

### 2.1 `compagnon_lesson`

Schéma d'entrée :

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["action"],
  "properties": {
    "action": { "type": "string", "enum": ["create", "complete"] },
    "title": { "type": "string" },
    "goal": { "type": "string" },
    "critique": { "type": "string" },
    "tags": { "type": "array", "items": { "type": "string" } },
    "lesson_id": { "type": "string" },
    "summary": { "type": "string" },
    "changes": {
      "type": "array",
      "maxItems": 100,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["what", "why"],
        "properties": {
          "file": { "type": "string" },
          "what": { "type": "string" },
          "why": { "type": "string" }
        }
      }
    },
    "concepts": { "type": "array", "items": { "type": "string" } }
  }
}
```

Comportement :

- `action: "create"` exige `title` à l'exécution (le schéma ne le met pas dans `required`, mais `createLesson` lève `"title" is required.` si vide). Utilise `title`, `goal`, `critique`, `tags` et le répertoire projet (`ctx.location.directory`) pour `project`.
- `action: "complete"` exige `lesson_id` à l'exécution. Utilise `summary`, `changes`, `concepts`. `concepts` sert au contrôle de couverture : chaque concept sans flashcard portant ce tag produit un `Coverage warning`.
- Une action inconnue répond `Unknown action "<action>". Use "create" or "complete".`

Métadonnées :

| Cas | `metadata` |
|---|---|
| `create` | `{ lesson_id, title, project }` |
| `complete` | `{ lesson_id, score: { answered, correctFirstTry, total }, cards, uncovered_concepts }` |

Textes : `Lesson ready (<id>): <titre>` et `Lesson complete (<id>): score <correctFirstTry>/<total>, cards <n>.` (+ warning éventuel).

### 2.2 `compagnon_items`

Schéma d'entrée :

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["lesson_id"],
  "properties": {
    "lesson_id": { "type": "string" },
    "summary": { "type": "string" },
    "notes": {
      "type": "array",
      "maxItems": 50,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["title", "body"],
        "properties": {
          "title": { "type": "string" },
          "body": { "type": "string" }
        }
      }
    },
    "quiz": {
      "type": "array",
      "maxItems": 50,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["question", "options", "answer_index"],
        "properties": {
          "question": { "type": "string" },
          "options": {
            "type": "array",
            "items": { "type": "string" },
            "minItems": 2,
            "maxItems": 4
          },
          "answer_index": { "type": "integer", "minimum": 0 },
          "explanation": { "type": "string" },
          "tags": { "type": "array", "items": { "type": "string" } },
          "kind": { "type": "string", "enum": ["predict", "check", "diff"] }
        }
      }
    },
    "flashcards": {
      "type": "array",
      "maxItems": 100,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["front", "back"],
        "properties": {
          "front": { "type": "string" },
          "back": { "type": "string" },
          "tags": { "type": "array", "items": { "type": "string" } }
        }
      }
    },
    "changes": {
      "type": "array",
      "maxItems": 100,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["what", "why"],
        "properties": {
          "file": { "type": "string" },
          "what": { "type": "string" },
          "why": { "type": "string" }
        }
      }
    }
  }
}
```

Comportement :

- `lesson_id` est obligatoire ; vide ou absent → `` `lesson_id` is required. Call `compagnon_lesson` first. ``.
- `lesson_id` inconnu → `Unknown lesson_id "<id>". Call compagnon_lesson first.` (erreur douce, pas `isError`).
- `notes`, `quiz` et `flashcards` sont **ajoutés** à la leçon. `summary` et `changes` sont **remplacés** quand ils sont fournis (`lesson.summary = ...`, `lesson.changes = ...`), pas concaténés.
- Les tableaux sont tronqués côté handler à 50 notes, 50 quiz, 100 flashcards et 100 changements ; le schéma doit déjà les borner.
- Un quiz exige une question, 2 à 4 options et un `answer_index` entier dans l'intervalle ; le runtime vérifie au moins 2 options et l'index, le maximum de 4 est porté par le schéma.
- Chaque flashcard exige `front` et `back` non vides ; chaque note exige `title` et `body` non vides.

Métadonnées : `{ flashcard_ids, quiz_ids, notes, flashcards, quizzes }`. Attention : `notes` est un **compte**, pas le tableau des notes. Texte : `Added <n> flashcards, <m> quizzes, <k> notes.`

### 2.3 `compagnon_answer`

Schéma d'entrée (aucun champ requis) :

```json
{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "quiz_id": { "type": "string" },
    "chosen_index": { "type": "integer" },
    "card_id": { "type": "string" },
    "grade": { "type": "string", "enum": ["again", "hard", "good", "easy"] }
  }
}
```

Comportement, dans cet ordre :

1. Si `quiz_id` est non vide → `answerQuiz(deck, { quiz_id, chosen_index, source: "agent" })`.
   - `chosen_index` doit être un entier ; sinon la valeur de repli est `chosen_index ?? -1`, puis `-1` si ce n'est pas un nombre.
   - Un index hors intervalle produit une erreur douce : `chosen_index must be between 0 and <n-1>.`
   - La correction est faite par `deck.ts` ; le tool ne juge jamais lui-même. Une mauvaise réponse crée au plus une flashcard de rattrapage, due dans 10 minutes.
2. Sinon, si `card_id` est non vide et `grade` vaut exactement `again`, `hard`, `good` ou `easy` → `gradeCard`.
3. Sinon → ``pass: nothing to grade (need `quiz_id`+`chosen_index`, or `card_id`+`grade`).``

Une erreur de deck (quiz/card inconnu) est renvoyée en texte doux. `compagnon_answer` ne fait aucun appel LLM et ne note pas les cartes lui-même : `answerQuiz` et `gradeCard` sont les seuls chemins de notation.

Métadonnées :

| Cas | `metadata` |
|---|---|
| Quiz | `{ correct, chosen, correct_index, correct_answer, explanation, created_flashcard, lesson_score }` |
| Carte | `{ card_id, next_due, interval_days }` |

Textes : `Correct. <réponse>` / `Not correct. Correct answer: <réponse>` et `Graded <card_id> <grade>; next due <ISO>.`

### 2.4 Exemples d'appels JSON valides

Ouvrir une leçon :

```json
{
  "action": "create",
  "title": "React hooks",
  "goal": "Comprendre useEffect",
  "critique": "Les effets s'exécutent après le paint",
  "tags": ["react", "hooks"]
}
```

Ajouter des items :

```json
{
  "lesson_id": "lesson_abc123",
  "summary": "Les hooks commencent par l'état",
  "notes": [
    { "title": "Effet", "body": "S'exécute après le rendu" }
  ],
  "quiz": [
    {
      "question": "Quand useEffect s'exécute-t-il ?",
      "options": ["Avant le rendu", "Après le paint", "Jamais"],
      "answer_index": 1,
      "explanation": "Après le paint du navigateur.",
      "tags": ["react"],
      "kind": "check"
    }
  ],
  "flashcards": [
    {
      "front": "Qu'est-ce que useEffect ?",
      "back": "Un hook d'effet après rendu.",
      "tags": ["react"]
    }
  ],
  "changes": [
    { "file": "src/App.tsx", "what": "Ajout de l'effet", "why": "Synchroniser le titre" }
  ]
}
```

Fermer une leçon :

```json
{
  "action": "complete",
  "lesson_id": "lesson_abc123",
  "summary": "Leçon sur les hooks terminée",
  "changes": [
    { "file": "src/App.tsx", "what": "Ajout de l'effet", "why": "Synchroniser le titre" }
  ],
  "concepts": ["react", "closure"]
}
```

Répondre à un quiz :

```json
{ "quiz_id": "quiz_abc123", "chosen_index": 1 }
```

Noter une flashcard :

```json
{ "card_id": "card_abc123", "grade": "good" }
```

## 3. `question` natif et approbation exacte

### 3.1 Pas de tool `compagnon_question`

Le plugin n'enregistre pas de tool `compagnon_question` et n'enveloppe pas l'outil natif. Il utilise l'outil `question` fourni par OpenCode (`QUESTION_TOOL_NAME = "question"`). Les tests vérifient l'absence de `compagnon_question` dans les sources et les skills, et l'absence de `ctx.tool.transform` dans `question.ts`.

Le contrat demandé au modèle est porté par le skill `compagnon` (description et contenu) ; `QUESTION_SYSTEM` est ajouté au contexte d'une session active et non off. Il n'est pas validé runtime par le plugin : les constantes `MAX_HEADER_LENGTH = 12`, `MIN_OPTIONS = 2` et `MAX_OPTIONS = 4` décrivent le contrat, mais c'est l'outil natif qui présente le formulaire.

### 3.2 Libellés et forme du checkpoint

| Élément | Valeur exacte |
|---|---|
| Outil | `question` |
| En-tête maximal | 12 caractères |
| Options | 2 à 4, courtes, avec description brève |
| Présélection | Aucune |
| Titre du checkpoint d'implémentation | `Present this step` |
| Libellé combiné du checkpoint | `Present this step → Implement this step` |
| Option qui approuve | `Implement this step` |
| Confirmation de design | `Confirm and continue` |
| Discussion | `Discuss` |
| Option personnalisée native | `Type something.` |

Règles d'usage :

- une seule question par appel ;
- le checkpoint d'implémentation affiche le titre `Present this step` puis l'option exacte `Implement this step` ; `Present this step` seul n'approuve jamais ;
- le libellé combiné `Present this step → Implement this step` est le nom du checkpoint, pas une valeur d'approbation ; il ne doit pas être confondu avec la valeur exacte ;
- `Confirm and continue` confirme le design et ne donne aucun budget d'écriture ;
- `Discuss` ouvre la discussion et n'approuve rien ;
- `Type something.` est l'option de texte libre du formulaire natif ; le texte libre n'approuve pas ;
- sans UI, le modèle bascule sur le fallback texte : options numérotées, fin de tour, attente d'une réponse explicite. Le texte de fallback (`FALLBACK_TEXT`) ne compte jamais comme réponse, et cancel/dismiss ne vaut pas approbation.

### 3.3 Ce qui approuve

Deux chemins seulement peuvent produire une approbation.

**A. `form.replied` avec la valeur exacte**

L'événement doit être de type `form.replied`. Son `data.answer` doit être un objet non tableau, et au moins une de ses valeurs doit être exactement la chaîne :

```text
Implement this step
```

La comparaison est stricte : pas de trim, pas de casse différente, pas de sous-chaîne. `Present this step`, `Present this step → Implement this step`, `Implement`, `implement this step`, ` Implement this step` et `Implement this step ` sont refusés.

**B. `execute.after` avec une preuve `Tool.Result` exacte**

L'événement doit avoir :

- `event.tool === "question"` ;
- `event.status === "completed"` ;
- un `event.result` réel, non `null` et non `undefined` ;
- une valeur exactement `Implement this step` dans l'une des surfaces autorisées du résultat :
  - `result` lui-même s'il est une chaîne ;
  - `result.output` si c'est une chaîne ;
  - `result.content` si c'est une chaîne ;
  - un élément de `result.content` de forme `{ type: "text", text: "Implement this step" }` ;
  - une valeur de `result.metadata` (objet non tableau).

Le chemin `execute.after` ne prouve jamais l'approbation par `event.input`, par `event.id`, par `event.effect`/`event.message`, ni par un `status: "completed"` seul. Les champs inventés `answer`, `answers`, `value`, `selected`, `choice` et `details` ne sont pas lus. Un `status: "error"` est refusé. Le texte de la question (`event.input.question`) sert uniquement à construire le texte de l'étape envoyée au builder ; il ne prouve pas l'approbation.

### 3.4 Ce qui n'approuve pas

| Entrée | Approbation |
|---|---|
| `form.created` | Non. |
| `form.cancelled` (cancel/dismiss) | Non ; ne révoque pas une approbation déjà accordée, mais ne peut pas approuver. |
| `form.replied` avec `{}` | Non. |
| `Confirm and continue` | Non. |
| `Discuss` | Non. |
| `Type something.` ou texte libre | Non. |
| Texte de fallback (`FALLBACK_TEXT`) | Non ; aucun texte de fallback ne compte comme réponse. |
| `Present this step` | Non. |
| `Present this step → Implement this step` | Non. |
| `pending`, `restart`, `compact` | Non. |
| Silence, absence de réponse | Non. |
| `continue`, `Continue` | Non. |
| Nombre, booléen, tableau, `string[]` | Non (pas de multiselect). |
| `Implement this step` avec espaces ou casse différente | Non. |
| `execute.after` completed sans `result` ou avec `{}` | Non. |
| `execute.after` `status: "error"` | Non. |

Un checkpoint en attente n'est pas une approbation. Un redémarrage, une compaction, une nouvelle invocation du skill ou un `continue` vers autre chose ne l'approuvent pas : le checkpoint doit être re-présenté et attendu. `COMPACT_INSTRUCTIONS` et la restauration rappellent que la décision pendante est dans `progress.md` (`## Pending decision`) ; ils ne l'approuvent pas. `resume` envoie un rappel synthétique pour re-présenter ce checkpoint, mais ce rappel n'approuve rien.

### 3.5 Déduplication

Chaque chemin utilise une clé exacte :

- `form.replied` → `form:<event.data.id>` ;
- `execute.after` → `question:<event.id>`.

`approveOnce(key, sid)` ajoute la clé une seule fois ; une seconde occurrence de la même clé est refusée. Les deux espaces de noms sont distincts et ne sont pas corrélés par un identifiant inventé : le code ne fabrique pas de correspondance entre l'ID de formulaire et le CallID de l'outil. Une clé refusée ne modifie ni le budget ni l'époque d'approbation.

Les clés et les listeners sont en mémoire ; `clear()` les vide au cleanup. `approveOnce` ne touche jamais au budget : seul `approveStep` modifie le budget ; le listener builder, lui, lance le builder sans y toucher.

### 3.6 Effet d'une approbation et budget

`approveImplementationCheckpoint(sid, payload)` :

- refuse si la session est off (`false`) ;
- accepte un texte d'étape ou `{ step }` ;
- marque `stepApprovedThisTurn`, `approvedThisTurn`, `approvedOnce` et incrémente `approvalEpoch` ;
- notifie chaque listener une fois.

Deux cas de budget :

| Configuration | Effet |
|---|---|
| Au moins un listener d'approbation (builder câblé, cas du plugin) | Le listener reçoit `(sid, step)` et lance le builder. Le budget du parent reste **0** et aucun `approveStep` n'est appelé ; le gate garde son état armé/désarmé. |
| Aucun listener (contrôleur seul, tests) | Fallback `approveStep(gateState)` : budget = `MUTATION_BUDGET`, soit **10**. |

Côté gate, chaque mutation non exemptée consomme un point de budget ; à 0, la mutation est refusée (mécanique détaillée dans [04-gate-builder-security.md](04-gate-builder-security.md)). Une session off fait sortir le hook de permission avant toute décision.

Le builder enfant contourne le gate de permissions et les hooks d'apprentissage ; le parent garde son budget à 0. L'appel d'approbation lui-même ne fait jamais : appel de permission, `ship`, `setEnabled`, écriture disque ou `ctx.session.synthetic`. C'est une autorisation en mémoire, liée à la session ; les drapeaux de tour sont remis à zéro par `newTurn`.

Quand un builder est actif, le modèle ne doit pas écrire l'étape lui-même : le budget parent reste volontairement à 0. Si le builder échoue, le modèle doit considérer l'étape comme pendante et re-présenter le checkpoint.

## 4. `takeUnreported` : rapport du dashboard

Les réponses données dans le dashboard sont enregistrées dans le deck avec `source: "dashboard"` et `reported: false`. Le flux de rapport est le suivant :

1. au hook `prompt`, si la session n'est ni off ni builder, le plugin appelle une fois `takeUnreported(compagnonDir())` ;
2. `takeUnreported` marque les tentatives comme `reported: true`, sauvegarde le deck et renvoie les lignes non rapportées ;
3. si des lignes existent, `formatQuizReport` les met en forme et le texte est stocké dans `pendingQuizReports` pour cette session ;
4. au hook `context` suivant, le texte est ajouté à `event.system` puis retiré de la map.

Le rapport n'est **pas** un `ctx.session.synthetic` et n'est pas un message de chat : il arrive comme texte système dans le contexte du tour. Format :

```text
Dashboard quiz report (<n> answer(s): <c> correct). Missed: "<question>" → clarify each in ONE phrase.
```

La partie `Missed` n'apparaît que s'il y a des erreurs. Une session off ne lit pas `takeUnreported` ; `/compagnon off` supprime aussi le rapport en attente. Un builder enfant est ignoré.

Ne pas confondre avec le rappel de cartes dues : celui-ci est un `ctx.session.synthetic` séparé, émis au plus une fois par session sur `session.idle`, avec `resume: false`, et désactivé quand `config.mode === "off"`. Le rapport `takeUnreported` reste, lui, un ajout de contexte.

## 5. Persistance et cycle de vie

| Donnée | Emplacement | Durée |
|---|---|---|
| `level`, `mode` | `~/.compagnon/config.json` | Persistante ; sauvegarde atomique, fichier `0600`. |
| `gate`, `ship` | `gateState` en mémoire | Perdus au redémarrage/`/reload` ; jamais lus depuis `config.gate`. |
| Off/on | `offSessions` en mémoire | Perdu au redémarrage/`/reload`. |
| Buffer de capture, approbations, dernières questions, rapports en attente | Maps/Sets en mémoire | Perdus au cleanup ou au redémarrage. |
| Ligne `Learning mode:` (`paused` ou `active`) | `.compagnon/profile.md` du projet | Persistant. |
| Notes réinitialisées | `.compagnon/{profile,progress,project-map}.md` + `backups/reset-*` | Persistant. |
| Leçons, cartes, quiz | `~/.compagnon/deck.json` | Persistant ; un deck global pour tous les projets. |
| Dashboard | Serveur loopback + URL en mémoire | Arrêté au cleanup ; jamais démarré au setup. |

Le setup lit `config` une fois. Les commandes `level` et `mode` modifient l'objet en mémoire puis écrivent le fichier ; les autres commandes ne écrivent pas `config.json`. Le dashboard utilise l'objet `config` chargé au setup pour `port`/`autoOpen`, d'où la nécessité d'un `/reload` après une édition manuelle.

## 6. Écarts et points de vigilance

Constats vérifiés dans le code actuel, à garder en tête lors de la lecture des autres documents :

- **`/compagnon` sans argument est muet.** Ce n'est pas un raccourci vers `status` et il n'affiche aucune aide.
- **`mode sidecar|inline|light` est surtout un réglage persisté/affiché.** Le seul effet mécanique de `mode off` posé par la commande est de couper le rappel de cartes dues et de synchroniser le niveau à 0. Les hooks, tools et le gate ne sont pas coupés par `mode off` ; pour cela, il faut `/compagnon off`.
- **Le niveau 0..5 n'est pas une barrière runtime complète.** Le niveau est stocké et affiché, mais aucun hook ne coupe l'apprentissage selon lui. Le gate lit le niveau pour son shape-check (≥ 3), et `/compagnon level 0` force `mode off`. Les autres sémantiques du dial restent descriptives, sans effet runtime.
- **`ship` peut afficher une durée différente de la durée réelle.** `ship 0 <raison>` affiche `0 minute(s)` alors que `gate.ts` applique 10 minutes ; une durée > 1440 minutes est affichée telle quelle alors qu'elle est plafonnée à 24 h.
- **`/compagnon review` n'existe pas** comme sous-commande, bien que le commentaire du niveau 5 dans `dial.ts` mentionne `/compagnon review`. La revue se fait via le skill `compagnon-review` ou le dashboard.
- **La déduplication `form:` / `question:` est exacte, pas croisée.** Les deux chemins ont des clés distinctes et le code ne cherche pas à les corréler ; une même interaction peut donc produire deux clés différentes. Le builder actif absorbe le second lancement, mais il n'y a pas de déduplication inter-événements par identifiant inventé.
- **Le texte libre est comparé à la valeur exacte.** Le prédicat `form.replied` ne peut pas distinguer un texte personnalisé saisi exactement `Implement this step` d'une option portant ce libellé ; le contrat repose sur la valeur exacte, pas sur la provenance de la sélection.
