# 02 — Commande `/compagnon`, outils d'apprentissage et `question`

Cette page décrit le contrat observable de la commande `/compagnon`, des trois outils `compagnon_*` et du checkpoint d'implémentation basé sur l'outil natif `question`. Elle suit le code de `src/index.ts`, `src/learning.ts`, `src/question.ts`, `src/gate.ts`, `skills/compagnon/behavior.md` et les tests `tests/command.test.ts`, `tests/tools.test.ts`, `tests/question.test.ts`, `tests/off.test.ts`. En cas d'écart, le code fait foi.

Renvois : [01-architecture.md](01-architecture.md), [03-state-capture-dashboard.md](03-state-capture-dashboard.md), [04-gate-builder-security.md](04-gate-builder-security.md), [06-review-fixes.md](06-review-fixes.md).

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
| `/compagnon learn [texte]` | Renvoie un prompt dans la même session avec le texte après `learn`, les `files`/`agents` d'origine, et le skill `compagnon` ajouté s'il manque. | Aucune écriture par la commande ; l'agent peut ensuite écrire `.compagnon/`. | Ignoré silencieusement. |
| `/compagnon status` | Répond avec gate/budget/ship de la session, URL dashboard (et `detached`), état découvert, profil actif/inactif, décision pendante, mode et niveau. | Lecture seule. | Fonctionne ; la réponse commence par `session off (memory only) — /compagnon on to resume; `. |
| `/compagnon gate on\|off` | Arme ou désarme le gate de **cette session** en mémoire. | Mémoire seulement (`gateStates`) ; `config.json` n'est pas modifié. | Ignoré silencieusement. |
| `/compagnon level 0..5` | Change le niveau du dial et synchronise le mode. | `~/.compagnon/opencode/config.json` (`level`), sauvegarde atomique. | Ignoré silencieusement. |
| `/compagnon mode sidecar\|inline\|light\|off` | Change le mode et synchronise le niveau. | `~/.compagnon/opencode/config.json` (`mode`), sauvegarde atomique. | Ignoré silencieusement. |
| `/compagnon model <provider/model[#variant]>\|inherit` | Change le modèle du builder. | `~/.compagnon/opencode/config.json` (`builderModel`), sauvegarde atomique. | Ignoré silencieusement. |
| `/compagnon worktree auto\|on\|off` | Règle le mode worktree du builder (`auto` = profil actif seulement). | `~/.compagnon/opencode/config.json` (`builderWorktree`), sauvegarde atomique. | Ignoré silencieusement. |
| `/compagnon ship [minutes] <raison>` | Désarme temporairement le gate de la session pendant `minutes` (défaut 10, plafond 24 h) avec une raison obligatoire. | Mémoire seulement (`shipUntil`, `shipReason` de la session). | Ignoré silencieusement. |
| `/compagnon pause` | Écrit `Learning mode: paused` dans le `profile.md` du projet. | Projet : `.compagnon/profile.md`. | Ignoré silencieusement. |
| `/compagnon resume` | Écrit `Learning mode: active`, puis envoie un rappel synthétique pour re-présenter un checkpoint en attente. | Projet : `profile.md` ; rappel `ctx.session.synthetic` (`compagnon-resume`). | Ignoré silencieusement. |
| `/compagnon reset` | Prévisualise les notes à réinitialiser et affiche une empreinte ; ne touche à rien. | Aucune écriture. | Ignoré silencieusement. |
| `/compagnon reset <empreinte>` | Vérifie l'empreinte, sauvegarde puis remplace `profile.md`, `progress.md`, `project-map.md`. | Projet : notes + `backups/reset-<ISO>-<rand>/`. | Ignoré silencieusement. |
| `/compagnon dashboard on\|off\|open` | Démarre/arrête le serveur, ou ouvre l'URL dans le navigateur. | URL et serveur en mémoire ; `config.dashboard.port` est lu au setup. | Fonctionne (y compris off). |
| `/compagnon off` | Coupe l'apprentissage pour cette session : hooks, tools, gate, builder, capture, approvals. | Mémoire seulement (`offSessions`) ; le disque n'est pas touché. | Idempotent. |
| `/compagnon on` | Réactive l'apprentissage pour cette session. | Mémoire seulement. | Fonctionne. |

Le filtre « off » est appliqué avant tout handler. La liste autorisée en off est exactement : `""` (sans argument), `off`, `on`, `status`, `dashboard`. Toute autre sous-commande est ignorée sans message d'erreur, y compris `gate`, `level`, `mode`, `model`, `worktree`, `ship`, `pause`, `resume`, `reset` et `learn`. Les sous-commandes interdites ne produisent donc ni effet ni réponse d'usage.

### 1.2 Détail par sous-commande

#### Sans argument

`/compagnon` ne montre ni aide ni statut : aucun handler ne correspond et la commande se termine sans réponse. C'est un no-op, pas un alias de `status`.

#### `learn`

`/compagnon learn hooks` envoie `hooks` comme texte. Le premier mot `learn` est retiré ; les pièces jointes (`files`, `agents`) et les skills existants sont conservés, et `compagnon` est ajouté à la fin de la liste des skills s'il n'y est pas déjà. Sans texte après `learn`, le texte original (`learn`) est renvoyé. La commande ne modifie aucun état elle-même : si le profil global `~/.compagnon/opencode/learner.md` ou le profil projet `.compagnon/profile.md` manque, l'agent lit `onboarding.md` et crée le global puis le projet.

#### `status`

La réponse contient, dans cet ordre :

- le préfixe off éventuel ;
- `gate on|off` et `budget <n>/10` pour la session courante ;
- `ship none` ou `ship <minutes> min (<raison>)` ;
- `dashboard off`, `dashboard active at <url>`, ou `dashboard active at <url> (detached — owned by another session)` ;
- `state <dir|none> (active|inactive)`, `pending no` ou `pending yes (pending decision)` ;
- `builder model <provider/model[#variant]|parent>` ;
- `worktree auto|on|off` (mode worktree du builder) ;
- `mode <mode>`, `level <n> (<nom>)`.

Le répertoire d'état est découvert à chaque appel par `discoverStateDir(ctx.location.directory)`. Le profil est actif si `profileIsActive` accepte le fichier ; une décision est pendante si `progress.md` contient un titre `##` commençant par `Pending` (insensible à la casse), par exemple `## Pending decision`.

#### `gate on|off`

Valeurs acceptées : `on` et `off`, insensibles à la casse. Toute autre valeur répond :

```text
compagnon gate: usage — /compagnon gate on|off.
```

Le gate démarre toujours désarmé au setup (`createGateState(false)`), même si `config.json` contient `"gate": "on"` : ce champ n'est pas lu pour armer le gate. `gate` ne persiste rien et n'affecte que la session courante ; les autres sessions gardent leur propre état. Une session off ignore la commande. `/compagnon off` supprime l'état de gate de la session ; après `on`, le gate reste off jusqu'à un nouveau `gate on`.

#### `level 0..5`

Valeur valide : entier de 0 à 5. Toute autre valeur (vide, texte, `1.5`, `6`) répond :

```text
compagnon level: usage — /compagnon level 0..5.
```

La commande met à jour `config.level`, synchronise la paire niveau/mode, puis sauvegarde `config.json`. Si la sauvegarde échoue, l'ancien `level`/`mode` est restauré en mémoire et la commande répond `compagnon level: not saved.` La synchronisation ne touche ni pause/resume ni le gate :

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

La commande met à jour `config.mode`, synchronise la paire niveau/mode, puis sauvegarde `config.json`. Si la sauvegarde échoue, l'ancienne paire est restaurée en mémoire et la commande répond `compagnon mode: not saved.`

- mode `off` → niveau 0 ;
- mode enseignant (`sidecar`, `inline`, `light`) avec niveau 0 → niveau 1.

Le mode est persisté et affiché par le dashboard. Dans le code actuel, `sidecar`, `inline` et `light` ne changent pas le comportement du plugin ; `off` est lu par le rappel de cartes dues (`capture-glue.ts`) et coupe ce rappel. `mode off` n'est pas `/compagnon off` : il ne coupe ni les hooks, ni les tools, ni le gate de la session.

#### `model <provider/model[#variant]>|inherit`

`inherit` vide `config.builderModel` : le builder reprend le modèle de la session parente. Sinon la référence est validée, sauvegardée dans `config.json`, et utilisée au prochain run du builder.

```text
compagnon model: builder mistral/mistral-large-4#high.
compagnon model: builder inherits the parent model.
```

Une référence sans `/`, avec un provider ou un model vide, ou une variante inconnue est refusée :

```text
compagnon model: invalid reference — use provider/model[#variant].
compagnon model: not available — mistral/missing.
compagnon model: unknown variant — mistral/mistral-large-4#nope.
```

Si la sauvegarde échoue, l'ancienne valeur est restaurée et la commande répond `compagnon model: not saved.` Le modèle est lu à chaque run : aucun `/reload` n'est nécessaire.

#### `worktree auto|on|off`

Valeurs acceptées : `on` et `off`, insensibles à la casse. Toute autre valeur répond :

```text
compagnon worktree: usage — /compagnon worktree auto|on|off.
```

`auto` (défaut) active le worktree uniquement quand le profil d'apprentissage est actif, que la session n'est pas off et que `mode` n'est pas off ; un profil `paused` ou absent retombe sur le main. `on` force le worktree, `off` force le main. La commande répond `compagnon worktree: auto|on|off.` Si la sauvegarde échoue, l'ancienne valeur est restaurée et la commande répond `compagnon worktree: not saved.` Comme `builderModel`, la valeur est lue à chaque run : aucun `/reload` n'est nécessaire.

`worktree` ne lance rien et ne touche ni au gate ni au budget : c'est un réglage du cycle du builder (détail du cycle, des échecs et des invariants : [04](04-gate-builder-security.md) §8.8). `status` affiche `worktree auto (on|off)`, `worktree on` ou `worktree off`.

#### `ship [minutes] <raison>`

La raison est obligatoire. Si le premier argument correspond à `^\d+(?:\.\d+)?$`, il devient la durée ; sinon la durée vaut 10 minutes et le premier argument fait partie de la raison. Exemples :

- `/compagnon ship 5 hotfix` → 5 minutes, raison `hotfix` ;
- `/compagnon ship hotfix` → 10 minutes, raison `hotfix` ;
- `/compagnon ship 5` → erreur d'usage, car la raison est vide.

Sans raison :

```text
compagnon ship: usage — /compagnon ship [minutes] <reason> (reason required).
```

La durée est calculée **avant** l'appel : une valeur non strictement positive retombe sur 10 minutes, une valeur supérieure à 1440 minutes est plafonnée à 24 h. La réponse affiche donc la durée effective (`ship: open for <minutes> minute(s)`), pas la valeur brute demandée.

`ship` ne change pas `enabled` : il désarme temporairement les refus du gate de la session, il ne l'arme pas. La raison et l'échéance restent en mémoire. La réponse précise `Gate stays on|off`.

#### `pause` et `resume`

Les deux commandes cherchent le `profile.md` du projet via `discoverStateDir`. Sans répertoire d'état ou sans `profile.md`, elles répondent :

```text
No learner profile in this project — run /compagnon learn first.
```

Sinon, `setLearningModeLine` remplace ou insère une ligne `Learning mode: paused|active`. Si l'écriture échoue (fichier non régulier, trop gros, erreur d'écriture) :

```text
Could not update profile.md.
```

`pause` répond que les checkpoints sont arrêtés et que notes/deck sont conservés. `resume` répond que le mode est actif, puis envoie un `ctx.session.synthetic` demandant de relire `progress.md` et de re-présenter le checkpoint en attente. Ce rappel synthétique n'est pas une approbation : pause et resume ne touchent ni au gate ni au budget. `pause` ne désinstalle pas les tools et n'empêche pas un appel direct à `compagnon_*` ; elle rend le profil inactif pour la restauration et le contexte.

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

Une empreinte d'un autre projet ou d'un état modifié est refusée avant toute écriture. Le deck global `~/.compagnon/opencode/` n'est pas touché ; seules les trois notes du projet le sont, et les liens symboliques ne sont pas suivis.

#### `dashboard on|off|open`

`dashboard on` démarre le serveur loopback via `createDashboardLifecycle.start({ sessionID, delivery })` et notifie :

```text
Dashboard: <url>
```

ou, si une autre session sert déjà le même BUILD :

```text
Dashboard: <url> (detached — owned by another session).
```

En cas d'échec :

```text
Dashboard unavailable.
```

`dashboard on` **n'ouvre jamais le navigateur**. Le serveur démarre aussi automatiquement, silencieusement (sans notification ni navigateur), à la première `compagnon_lesson create` d'une session active.

`dashboard open` démarre le serveur s'il ne tourne pas, puis ouvre l'URL dans le navigateur par défaut du système :

```text
Dashboard opened: <url>
```

`dashboard off` arrête le serveur possédé et répond :

```text
compagnon dashboard: stopped.
```

Si l'URL appartenait à une autre session, la réponse précise `stopped (detached — owned by another session)` et le serveur étranger n'est pas fermé : seule la référence locale est oubliée.

Sans argument valide :

```text
compagnon dashboard: usage — /compagnon dashboard on|off|open.
```

Le dashboard reste disponible quand la session est off. `config.dashboard.port` est lu au setup ; modifier `config.json` à la main demande un `/reload`.

#### `off` et `on`

`off` est total et memory-only :

- ajoute `sessionID` à `offSessions` ;
- vide le buffer de capture de la session ;
- supprime la dernière question mémorisée, l'état de gate de la session, les approvals et les formulaires `question` suivis ;
- annule un builder actif (interruption et suppression de l'enfant) sans rapport ;
- ne touche pas au disque, au dashboard, au deck ni aux notes.

`on` retire seulement `sessionID` de `offSessions`. Aucun des deux ne répond. L'état off n'est pas persisté : un nouveau `setup` (redémarrage, `/reload`) repart avec toutes les sessions actives. Un `off` répété est sans effet supplémentaire.

## 2. Outils d'apprentissage

`registerLearningTools(ctx.tool, isOff, ctx.location.directory, isDenied)` enregistre exactement trois tools :

| Tool | Rôle |
|---|---|
| `compagnon_lesson` | Ouvrir (`create`) ou fermer (`complete`) une leçon sur le deck partagé. |
| `compagnon_items` | Ajouter notes, quiz, flashcards et changements à une leçon live. |
| `compagnon_answer` | Faire corriger un quiz et/ou planifier une flashcard par le deck. |

Caractéristiques communes :

- `input.type: "object"` et `additionalProperties: false` pour les trois schémas ;
- résultat structurel `{ content, metadata? }`, où `content` est `[{ type: "text", text }]` ;
- `metadata` porte les identifiants et les compteurs ; pas de `details`, pas de `isError`, aucune exception ne remonte ;
- toute erreur (deck, entrée inconnue, identifiant absent) est convertie en texte doux dans `content` ;
- si la session est off **ou** si c'est une session builder, le tool renvoie `compagnon off for this session.` sans metadata et sans écrire sur le disque ;
- l'enregistrement reste global : le filtre est évalué à chaque exécution avec `context.sessionID`.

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

Métadonnées : `create` → `{ lesson_id, title, project }` ; `complete` → `{ lesson_id, score: { answered, correctFirstTry, total }, cards, uncovered_concepts }`.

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
- `notes`, `quiz` et `flashcards` sont **ajoutés** à la leçon. `summary` et `changes` sont **remplacés** quand ils sont fournis, pas concaténés.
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

Comportement :

1. Si `quiz_id` est non vide → `answerQuiz(deck, { quiz_id, chosen_index, source: "agent" })`.
   - `chosen_index` doit être un entier ; sinon la valeur de repli est `-1`.
   - Un index hors intervalle produit une erreur douce : `chosen_index must be between 0 and <n-1>.`
   - La correction est faite par `deck.ts` ; le tool ne juge jamais lui-même. Une mauvaise réponse crée au plus une flashcard de rattrapage, due dans 10 minutes.
2. Si `card_id` est non vide et `grade` vaut exactement `again`, `hard`, `good` ou `easy` → `gradeCard`.
3. Les deux peuvent être fournis **dans le même appel** : un quiz et une carte sont notés indépendamment, et l'échec de l'un ne masque pas le résultat de l'autre.
4. Si rien n'est notable → ``pass: nothing to grade (need `quiz_id`+`chosen_index`, or `card_id`+`grade`).``

Une erreur de deck (quiz/card inconnu) est renvoyée en texte doux. `compagnon_answer` ne fait aucun appel LLM et ne note pas les cartes lui-même : `answerQuiz` et `gradeCard` sont les seuls chemins de notation.

Métadonnées : quiz → `{ correct, chosen, correct_index, correct_answer, explanation, created_flashcard, lesson_score, quiz_id }` ; carte → `{ card_id, next_due, interval_days, grade }`. Les deux blocs sont fusionnés quand les deux notations réussissent.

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
  "notes": [{ "title": "Effet", "body": "S'exécute après le rendu" }],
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

Répondre à un quiz et noter une carte dans le même appel :

```json
{ "quiz_id": "quiz_abc123", "chosen_index": 1, "card_id": "card_abc123", "grade": "good" }
```

## 3. `question` natif et approbation exacte

### 3.1 Pas de tool `compagnon_question`

Le plugin n'enregistre pas de tool `compagnon_question` et n'enveloppe pas l'outil natif. Il utilise l'outil `question` fourni par OpenCode (`QUESTION_TOOL_NAME = "question"`). Les tests vérifient l'absence de `compagnon_question` dans les sources et les skills, et l'absence de `ctx.tool.transform` dans `question.ts`.

Le contrat demandé au modèle est porté par le skill `compagnon` et par `QUESTION_SYSTEM`, poussé dans le contexte d'une session active et non off. Il n'est pas validé runtime par le plugin : `MAX_HEADER_LENGTH = 12`, `MIN_OPTIONS = 2` et `MAX_OPTIONS = 4` décrivent le contrat, mais c'est l'outil natif qui présente le formulaire.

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
- le libellé combiné `Present this step → Implement this step` est le nom du checkpoint, pas une valeur d'approbation ;
- `Confirm and continue` confirme le design et ne donne aucun budget d'écriture ;
- `Discuss` ouvre la discussion et n'approuve rien ;
- `Type something.` est l'option de texte libre ; le texte libre n'approuve pas (sauf s'il vaut exactement la chaîne d'approbation, voir §6) ;
- sans UI, le modèle bascule sur le fallback texte : options numérotées, fin de tour, attente d'une réponse explicite. `FALLBACK_TEXT` ne compte jamais comme réponse, et cancel/dismiss ne vaut pas approbation.

### 3.3 Ce qui approuve

Trois surfaces participent, mais deux chemins seulement produisent une approbation.

**A. `form.created` identifie le formulaire (n'approuve pas)**

`form.created` enregistre un formulaire dans `questionForms` si :

- l'événement vient de la même location que le plugin ;
- `data.form.metadata.kind === "question"` ;
- `data.form.id` est une chaîne non vide ;
- la session est active et non builder.

`metadata.tool.id` est mémorisé quand il est présent. `form.created` ne déclenche jamais `approveImplementationCheckpoint`.

**B. `form.replied` avec la valeur exacte**

L'événement doit être `form.replied`, son `data.id` doit correspondre à un formulaire **suivi** de la **même session**, et `data.answer` doit être un objet non tableau dont au moins une valeur est exactement :

```text
Implement this step
```

La comparaison est stricte : pas de trim, pas de casse différente, pas de sous-chaîne. `Present this step`, `Present this step → Implement this step`, `Implement`, `implement this step`, ` Implement this step` et `Implement this step ` sont refusés. `form.created`, `form.cancelled`, un formulaire non suivi et un formulaire d'une autre session n'approuvent jamais.

**C. `execute.after` avec une preuve `Tool.Result` exacte**

L'événement doit avoir :

- `event.tool === "question"` ;
- `event.status === "completed"` ;
- un `event.result` réel, non `null` et non `undefined` ;
- une valeur exactement `Implement this step` dans l'une des surfaces autorisées :
  - `result` lui-même s'il est une chaîne ;
  - `result.output` si c'est une chaîne, ou `result.output.answers` au format natif `string[][]` aplati ;
  - `result.content` si c'est une chaîne, ou un élément `{ type: "text", text: "Implement this step" }` ;
  - `result.metadata` : `metadata.answers` (`string[][]`) ou une valeur exacte.

Le chemin `execute.after` ne prouve jamais l'approbation par `event.input`, par `event.id` seul, par `event.effect`/`event.message`, ni par un `status: "completed"` seul. Les champs inventés `answer`, `answers`, `value`, `selected`, `choice` et `details` ne sont pas lus. Un `status: "error"` est refusé. Le texte de la question (`event.input.questions[0].question`, sinon `event.input.question`) sert uniquement à construire le texte de l'étape envoyée au builder.

### 3.4 Ce qui n'approuve pas

| Entrée | Approbation |
|---|---|
| `form.created` | Non ; identifie seulement le formulaire. |
| `form.cancelled` (cancel/dismiss) | Non ; ne révoque pas une approbation déjà accordée. |
| `form.replied` avec `{}` | Non. |
| `form.replied` d'un formulaire non suivi / autre session | Non. |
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

Chaque signal utilise une clé exacte :

- `execute.after` → `question:<event.id>` ;
- `form.replied` → `question:<metadata.tool.id>` quand `form.created` l'a fourni, sinon `form:<data.id>`.

Quand les deux canaux partagent `question:<tool.id>`, le second signal constate `stepApproved(sid)` et consomme simplement la clé : il n'appelle pas une seconde fois `approveImplementationCheckpoint`, ne relance pas le builder et ne modifie pas le budget. Sans `tool.id`, les deux espaces de noms restent distincts ; le code ne fabrique pas de correspondance.

`approveOnce(key, sid)` ajoute la clé une seule fois ; une seconde occurrence est refusée. Les clés et les listeners sont en mémoire, par session ; `clearSession(sid)` et le cleanup les vident. `approveOnce` ne touche jamais au budget : seul `approveStep` modifie le budget ; le listener builder, lui, lance le builder sans y toucher.

### 3.6 Effet d'une approbation et budget

`approveImplementationCheckpoint(sid, payload)` :

- refuse si la session est off (`false`) ;
- accepte un texte d'étape ou `{ step }` ;
- marque `stepApproved(sid)`, `approvedThisTurn`, `approvedOnce` et incrémente `approvalEpoch` ;
- notifie chaque listener une fois.

Deux cas de budget :

| Configuration | Effet |
|---|---|
| Au moins un listener (builder câblé, cas du plugin) | Le listener reçoit `(sid, step)` et lance le builder. Le budget du parent reste **0** et aucun `approveStep` n'est appelé. |
| Aucun listener (contrôleur seul, tests) | Fallback `approveStep(gateFor(sid))` : budget = `MUTATION_BUDGET`, soit **10** pour cette session. |

Côté gate, chaque mutation non exemptée consomme un point de budget ; à 0, la mutation est refusée (détail : [04](04-gate-builder-security.md)). Une session off fait sortir le hook de permission avant toute décision.

Le builder enfant contourne le gate de permissions et les hooks d'apprentissage ; le parent garde son budget à 0. L'appel d'approbation lui-même ne fait jamais : appel de permission, `ship`, `setEnabled`, écriture disque ou `ctx.session.synthetic`. C'est une autorisation en mémoire, liée à la session ; les drapeaux de tour sont consommés par le flush (`consumeStep`).

Quand un builder est actif, le modèle ne doit pas écrire l'étape lui-même. Si le builder échoue, le modèle doit considérer l'étape comme pendante et re-présenter le checkpoint.

## 4. `takeUnreported` : rapport du dashboard

Les réponses données dans le dashboard sont enregistrées dans le deck avec `source: "dashboard"` et `reported: false`. Le flux est désormais entièrement dans le hook `context` :

1. si la session n'est ni off ni builder, le plugin appelle `takeUnreported(compagnonDir())` au début du hook ;
2. `takeUnreported` marque les tentatives comme `reported: true`, sauvegarde le deck **seulement s'il y a des lignes** et renvoie les lignes non rapportées ;
3. `formatQuizReport` les met en forme et le texte est immédiatement poussé dans `event.system` — même si le profil est inactif ;
4. le hook poursuit ensuite avec la découverte d'état et la restauration.

Il n'y a plus de hook `prompt`, plus de `pendingQuizReports`, et plus de rapport à livrer « au tour suivant ». Le rapport n'est **pas** un `ctx.session.synthetic` et n'est pas un message de chat : il arrive comme texte système dans le contexte du même tour. Format :

```text
Dashboard quiz report (<n> answer(s): <c> correct). Missed: "<question>" → clarify each in ONE phrase.
```

La partie `Missed` n'apparaît que s'il y a des erreurs. Une session off ne lit pas `takeUnreported`. Un builder enfant est ignoré. Une tentative lue est marquée avant livraison : si le traitement échoue entre le marquage et le push, elle peut être perdue (pas de rejeu).

Ne pas confondre avec le rappel de cartes dues : celui-ci est un `ctx.session.synthetic` séparé, émis au plus une fois par session sur `session.idle`, avec `resume: false`, et désactivé quand `config.mode === "off"`. Le rapport `takeUnreported` reste un ajout de contexte.

## 5. Persistance et cycle de vie

| Donnée | Emplacement | Durée |
|---|---|---|
| `level`, `mode`, `builderModel`, `builderWorktree` | `~/.compagnon/opencode/config.json` | Persistante ; sauvegarde atomique, fichier `0600`. |
| `gate`, `ship` | `gateStates` en mémoire, par session | Perdus au redémarrage/`/reload` ou au `/compagnon off` de la session ; jamais lus depuis `config.gate`. |
| Off/on | `offSessions` en mémoire | Perdu au redémarrage/`/reload`. |
| Buffer de capture, approbations, formulaires suivis, dernière question | Maps/Sets en mémoire | Perdus au cleanup, au off ou au redémarrage. |
| Ligne `Learning mode:` (`paused` ou `active`) | `.compagnon/profile.md` | Persistant. |
| Notes réinitialisées | `.compagnon/{profile,progress,project-map}.md` + `backups/reset-*` | Persistant. |
| Leçons, cartes, quiz | `~/.compagnon/opencode/deck.json` | Persistant ; un deck global pour tous les projets. |
| Dashboard | Serveur loopback + URL en mémoire | Arrêté au cleanup ; jamais démarré au setup. |

Le setup lit `config` une fois. Les commandes `level`, `mode`, `model` et `worktree` modifient l'objet en mémoire puis écrivent le fichier ; les autres commandes ne écrivent pas `config.json`. Le dashboard utilise l'objet `config` chargé au setup pour `port`, d'où la nécessité d'un `/reload` après une édition manuelle. `builderModel` et `builderWorktree` sont relus à chaque run du builder.

## 6. Écarts et points de vigilance

- **`/compagnon` sans argument est muet.** Ce n'est pas un raccourci vers `status` et il n'affiche aucune aide.
- **`/compagnon review` n'existe pas** comme sous-commande, bien que le commentaire du niveau 5 dans `dial.ts` la mentionne. La revue se fait via le skill `compagnon-review` ou le dashboard.
- **`mode sidecar|inline|light` est surtout un réglage persisté/affiché.** Seul `mode off` coupe le rappel de cartes dues et synchronise le niveau à 0. Les hooks, tools et le gate ne sont pas coupés par `mode off` ; pour cela, il faut `/compagnon off`.
- **Le niveau 0..5 n'est pas une barrière runtime complète.** Le niveau est stocké et affiché, aucun hook ne coupe l'apprentissage selon lui ; le gate lit le niveau pour son shape-check (≥ 3), et `/compagnon level 0` force `mode off`.
- **`question` runtime dépend de l'hôte.** Si le résultat réel n'expose pas la valeur exacte, seul `form.replied` peut approuver.
- **La déduplication n'est unifiée que si `form.created` porte `tool.id`.** Sans ce champ, `form:` et `question:` restent deux clés ; `activeBuilders` empêche deux runs simultanés, pas un second run après la fin du premier.
- **Le texte libre est comparé à la valeur exacte.** Un texte personnalisé saisi exactement `Implement this step` est indistinguable d'une option portant ce libellé.
- **Notification dashboard via prompt.** `Dashboard: <url>` et `Dashboard unavailable.` passent par `ctx.session.prompt`, pas par `synthetic`.
