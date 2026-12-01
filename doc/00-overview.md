# compagnon — vue d'ensemble

## But

`compagnon` est le port OpenCode V2 de `pi-compagnon` : un plugin d'apprentissage par construction. L'apprenant conçoit et valide ; l'IA écrit le code, et le dial 0–5 règle la répartition. Le plugin fournit :

- des **checkpoints** Build, Design et Implementation, avec une approbation explicite pour lancer l'implémentation ;
- un **gate** mécanique optionnel, par session, qui bloque les écritures tant qu'aucune étape n'est approuvée ;
- un **dashboard** local auto-démarré, ouvert dans le navigateur sur commande (leçon en cours, cartes dues, quiz, progression) ;
- un **deck SM-2 global** pour les flashcards et les quiz ;
- une **capture** mécanique du travail effectué, sans LLM ni paraphrase.

Les détails de chaque brique sont dans les documents spécialisés : [01-architecture](01-architecture.md), [02-commandes/outils/question](02-commands-tools-question.md), [03-état/capture/dashboard](03-state-capture-dashboard.md), [04-gate/builder/sécurité](04-gate-builder-security.md), [05-développement/tests](05-development-testing.md), [06-fixes de review](06-review-fixes.md).

## Cible technique

- Dépôt : `Sokoshy/opencode-compagnon`, paquet `opencode-compagnon` (`0.1.0`), branche `main`.
- Point d'entrée : `src/index.ts`, `Plugin.define({ id: "compagnon", setup })`.
- SDK : `@opencode/plugin` (`^2.0.7`, résolu en `2.4.3` dans l'installation constatée) est la seule dépendance runtime.
- Langage : TypeScript strict, modules ESNext, imports `.ts` directs (`tsconfig.json`, `noEmit`).
- Tests : Bun (`bun test`, **349 tests / 18 fichiers**) ; typecheck : `tsc --noEmit`.
- État global : `~/.compagnon/opencode/` (`learner.md`, `config.json`, `deck.json`, `concepts.json`) ; état projet : `.compagnon/` (ou legacy `.sensible-vibes/`) dans la frontière Git. `learner.md` est le profil global partagé entre projets ; `.compagnon/profile.md` ne contient que le contexte projet.

## Arborescence réelle

```text
compagnon/
├── src/
│   ├── index.ts               # Plugin.define("compagnon") : câblage setup, hooks, événements, cleanup
│   ├── config.ts              # ~/.compagnon/opencode/config.json : défauts, lecture tolérante, écriture atomique
│   ├── state.ts               # découverte .compagnon/.sensible-vibes dans la frontière Git
│   ├── restore.ts             # message de restauration (pointeurs) + ligne des concepts shaky
│   ├── gate.ts                # cœur pur du gate : tools d'écriture, exemptions, analyse bash, decide
│   ├── permission-gate.ts     # glue permission.evaluate → shape-check + gate, deny-only, multi-ressources
│   ├── dial.ts                # niveaux 0–5, shape-check niveaux ≥ 3, cohérence level/mode
│   ├── question.ts            # question native, approbation exacte "Implement this step", dédup par session
│   ├── learning.ts            # outils compagnon_lesson/items/answer + schémas JSON
│   ├── deck.ts                # deck global SM-2 : leçons, cartes, quiz, concepts, verrou inter-processus
│   ├── capture.ts             # capture pure : mutations, flush du tour, note de build, merge build log
│   ├── capture-glue.ts        # buffer par tour, flush sur événements, rappel des cartes dues
│   ├── build-log.ts           # ajout mécanique sous "## Build log" de progress.md (atomique)
│   ├── builder.ts             # sous-agent compagnon-builder : session enfant, diff, rapport DATA
│   ├── worktree.ts            # mode worktree du builder : miroir, baseline, patch, apply au main
│   ├── model.ts               # références provider/model[#variant] du builder
│   ├── dashboard-server.ts    # serveur HTTP loopback + API JSON du dashboard
│   ├── dashboard-lifecycle.ts # auto-start du serveur, open navigateur, cache HTML
│   ├── profile.ts             # ligne "Learning mode:" (pause/resume)
│   └── reset.ts               # reset des notes : aperçu, empreinte, sauvegarde, remplacement atomique
├── tests/                     # 18 fichiers de tests Bun (349 tests, voir 05-development-testing)
├── skills/
│   ├── compagnon/             # SKILL.md, behavior.md, onboarding.md, state-templates.md
│   └── compagnon-review/      # SKILL.md (révision et quiz en chat)
├── dashboard/
│   └── dashboard.html         # page unique servie par le dashboard
├── reference/
│   └── domain-lexicon.md      # vocabulaire pour les domaines non logiciels
├── doc/                       # cette documentation (README + 00 à 06)
├── .gitignore                 # node_modules/, *.log, .DS_Store
├── package.json               # nom, export, scripts typecheck/test
├── tsconfig.json              # TypeScript strict, ESNext, noEmit
├── LICENSE
└── THIRD-PARTY-NOTICES.md     # ports MIT (vibe-wise, learn-with-claude)
```

`.git/` et `node_modules/` sont omis. `doc/` est créé par la documentation (`f242527`) et complété par ce journal.

## Installation et chargement

Le plugin se charge comme un paquet local OpenCode V2 :

1. **Déclaration dans la configuration** : ajouter `"plugins": ["./compagnon"]` à la configuration OpenCode, avec le chemin qui pointe vers ce dossier, puis exécuter `/reload`.
2. **Variante shim** : pour l'auto-découverte par projet, créer `.opencode/plugins/compagnon.ts` **hors de ce dépôt**. Le shim fait deux lignes et se contente de ré-exporter l'export par défaut de `compagnon/src/index.ts` ; il n'est pas versionné ici. Puis `/reload`.

`config.dashboard` est lu une seule fois au `setup` : modifier `~/.compagnon/opencode/config.json` (port) nécessite aussi `/reload`. Le gate est toujours initialisé OFF et vit en mémoire, **par session** ; `config.gate` n'alimente pas son état.

## Démarrage

- **`/compagnon learn`** : point d'entrée pédagogique. La commande renvoie le prompt avec le skill `compagnon` attaché ; elle ne crée aucun fichier à elle seule.
- **Checkpoints** : le skill pilote Build → Design → Implementation. La question native `question` est utilisée quand elle est disponible ; l'option exacte **`Implement this step`** approuve l'étape. `Confirm and continue`, `Discuss`, le texte libre et `Type something.` n'approuvent pas (détail : [02](02-commands-tools-question.md)).
- **Gate** : **off par défaut, par session**. `/compagnon gate on` l'arme pour la session courante ; `/compagnon ship [minutes] <raison>` ouvre une fenêtre temporaire ; `/compagnon gate off` le désarme. Dans le câblage livré, une approbation d'étape passe par le builder, pas par un budget d'écriture du parent (détail : [04](04-gate-builder-security.md)).
- **Dashboard** : le serveur démarre automatiquement à la première `compagnon_lesson create` (silencieusement, sans navigateur). `/compagnon dashboard on|off|open` démarre/arrête le serveur ou ouvre l'URL dans le navigateur par défaut. Le serveur écoute en loopback sur le port `4747` par défaut.
- **État** : `.compagnon/profile.md`, `progress.md`, `project-map.md` dans le projet ; le deck et les concepts sont globaux dans `~/.compagnon/opencode/`.
- **`/compagnon status`** : résume gate de la session, budget, ship, dashboard (avec mention `detached` si servi par une autre session), état découvert, décision pendante, modèle du builder, worktree du builder (`worktree auto|on|off`), mode et niveau.

La liste exhaustive des sous-commandes et outils est dans [02](02-commands-tools-question.md).

## Phases

| Phase | Contenu | Statut |
|---|---|---|
| 0 | Socle : `Plugin.define`, skills, commande `/compagnon`, cleanup | Livrée |
| 1 | Restauration à chaque `context`, instructions de compaction, rapport des réponses du dashboard | Livrée |
| 2 | `question` native, approbation exacte du checkpoint Implementation, dédup, suivi `form.created` | Livrée |
| 3 | Outils `compagnon_lesson`, `compagnon_items`, `compagnon_answer` et sous-commandes | Livrée |
| 4 | Gate de permissions deny-only par session, `gate`/`ship`/`level`/`mode`/`status` | Livrée |
| 5 | Capture de tour : mutations, quiz présentés, étape approuvée, concepts, build log, rappel des cartes dues | Livrée |
| 6 | Builder `compagnon-builder` : session enfant, diff, rapport DATA au parent | Livrée |
| 7 | Dashboard explicite `on/off`, sans démarrage automatique | Livrée |
| 8 | `/compagnon off/on` total, mémoire seulement | Livrée |
| 9 | TUI | Non faite |

## Limites connues

- **Le gate est heuristique, pas une frontière de sécurité** : `codemode` passe toujours, les tools inconnus échouent en open et l'analyse bash est best-effort (faux positifs et faux négatifs assumés). Il couvre les mutations de fichiers/état disque, pas les signaux de processus.
- **Scripts à shebang direct non couverts** : exécuter `./script.sh` ou un binaire arbitraire n'est pas analysé comme une commande mutante ; seuls les interpréteurs et commandes reconnus le sont.
- **`source`/`.` sont refusés quand le gate est armé** : c'est volontairement conservateur (le script peut écrire n'importe où), mais cela produit des faux positifs pédagogiques.
- **Le mode `sidecar|inline|light` est surtout descriptif** : persisté et affiché, il ne change pas le comportement du plugin ; seul `mode off` coupe le rappel de cartes dues. `mode off` n'est pas `/compagnon off`.
- **Le niveau 0–5 n'est pas injecté dans le contexte** : il est stocké/affiché, sert au shape-check ≥ 3 et force `mode off` au niveau 0 ; le reste du dial est une consigne pédagogique, pas une barrière runtime.
- **`question` runtime dépend de l'hôte** : les tests simulent `form.replied` et `execute.after` ; si le résultat réel de `question` n'expose pas la valeur exacte, seul `form.replied` peut approuver, jamais `execute.after` seul.
- **Texte libre exact** : un texte personnalisé saisi exactement `Implement this step` est indistinguable de l'option ; le contrat repose sur la valeur exacte, pas sur la provenance.
- **Builder = DATA, pas confiance** : le rapport du builder est injecté comme données, borné (20 fichiers / 50 k caractères de diff, 20 k de texte) et doit être validé par l'apprenant. Son diff est une photographie du working tree : il peut inclure des changements antérieurs au run — sauf en mode worktree, où le diff est calculé depuis un commit baseline et ne contient que le travail du run. La session enfant contourne volontairement le gate et tous les hooks d'apprentissage.
- **Worktree du builder (`auto` par défaut)** : `builderWorktree` (`/compagnon worktree auto|on|off`) fait tourner le builder dans un worktree Git jetable quand le profil est actif ; `on` force, `off` désactive. Le plugin applique le patch au main **avant** de supprimer le worktree. Si l'apply échoue, worktree et patch sont conservés (aucun code perdu, chemins dans le rapport). Un worktree frais n'a pas `node_modules`/`.venv`/`target` : les tests ne tournent qu'après retour dans le main, et le prompt du builder doit être autonome car `.compagnon/` peut y être absent (détail : [04](04-gate-builder-security.md)).
- **Cleanup best-effort** : le cleanup abandonne les souscriptions, vide les buffers et retire les sessions enfants sans attendre ; un arrêt brutal peut laisser des sessions enfants non retirées.
- **Modèle du builder configurable** : `builderModel` accepte `provider/model[#variant]` ; vide ou invalide retombe sur le modèle du parent. La valeur est lue à chaque run, sans `/reload`. Le builder reste toujours le sous-agent natif.
- **Off mémoire seulement** : `/compagnon off` n'est pas persisté ; un restart ou `/reload` remet la session en mode normal.
- **Phase 9 TUI non faite** : l'interaction passe par la commande, les skills, `question` et le dashboard HTML.
- **Le rapport `takeUnreported` est marqué avant livraison** : si le `context` n'arrive jamais, le rapport déjà marqué peut être perdu (pas de rejeu).

## Pour aller plus loin

- Architecture et flux : [01-architecture.md](01-architecture.md)
- Commandes, outils et question : [02-commands-tools-question.md](02-commands-tools-question.md)
- État, capture, deck et dashboard : [03-state-capture-dashboard.md](03-state-capture-dashboard.md)
- Gate, builder et sécurité : [04-gate-builder-security.md](04-gate-builder-security.md)
- Développement et tests : [05-development-testing.md](05-development-testing.md)
- Journal des fixes de review : [06-review-fixes.md](06-review-fixes.md)
