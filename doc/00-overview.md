# compagnon — vue d'ensemble

## But

`compagnon` est le port OpenCode V2 de `pi-compagnon` : un plugin d'apprentissage par construction. L'apprenant conçoit et valide ; l'IA écrit le code, et le dial 0–5 règle la répartition. Le plugin fournit :

- des **checkpoints** Build, Design et Implementation, avec une approbation explicite pour lancer l'implémentation ;
- un **gate** mécanique optionnel qui bloque les écritures tant qu'aucune étape n'est approuvée ;
- un **dashboard** local (leçon en cours, cartes dues, quiz, progression) ;
- un **deck SM-2 global** pour les flashcards et les quiz ;
- une **capture** mécanique du travail effectué, sans LLM ni paraphrase.

Les détails de chaque brique sont dans les documents spécialisés : [01-architecture](01-architecture.md), [02-commandes/outils/question](02-commands-tools-question.md), [03-état/capture/dashboard](03-state-capture-dashboard.md), [04-gate/builder/sécurité](04-gate-builder-security.md), [05-développement/tests](05-development-testing.md).

## Cible technique

- Dépôt : `Plugins/compagnon`, paquet `opencode-compagnon` (`0.1.0`).
- Point d'entrée : `src/index.ts`, `Plugin.define({ id: "compagnon", setup })`.
- SDK : `@opencode/plugin` (`^2.0.7`) est la seule dépendance runtime.
- Langage : TypeScript strict, modules ESNext, imports `.ts` directs (`tsconfig.json`, `noEmit`).
- Tests : Bun (`bun test`) ; typecheck : `tsc --noEmit`.
- État global : `~/.compagnon/` (`config.json`, `deck.json`, `concepts.json`) ; état projet : `.compagnon/` (ou legacy `.sensible-vibes/`) dans la frontière Git.

## Arborescence réelle

```text
compagnon/
├── src/
│   ├── index.ts               # Plugin.define("compagnon") : câblage setup, hooks, événements, cleanup
│   ├── config.ts              # ~/.compagnon/config.json : défauts, lecture tolérante, écriture atomique
│   ├── state.ts               # découverte .compagnon/.sensible-vibes dans la frontière Git
│   ├── restore.ts             # message de restauration (pointeurs) + ligne des concepts shaky
│   ├── gate.ts                # cœur pur du gate : tools d'écriture, exemptions, analyse bash, decide
│   ├── permission-gate.ts     # glue permission.evaluate → shape-check + gate, deny-only
│   ├── dial.ts                # niveaux 0–5, shape-check niveaux ≥ 3, cohérence level/mode
│   ├── question.ts            # question native, approbation exacte "Implement this step", dédup
│   ├── learning.ts            # outils compagnon_lesson/items/answer + schémas JSON
│   ├── deck.ts                # deck global SM-2 : leçons, cartes, quiz, concepts, verrou inter-processus
│   ├── capture.ts             # capture pure : mutations, flush du tour, note de build
│   ├── capture-glue.ts        # buffer par tour, flush sur événements, rappel des cartes dues
│   ├── build-log.ts           # ajout mécanique sous "## Build log" de progress.md
│   ├── builder.ts             # sous-agent compagnon-builder : session enfant, diff, rapport DATA
│   ├── dashboard-server.ts    # serveur HTTP loopback + API JSON du dashboard
│   ├── dashboard-lifecycle.ts # cycle on/off explicite, cache de la page HTML
│   ├── profile.ts             # ligne "Learning mode:" (pause/resume)
│   └── reset.ts               # reset des notes : aperçu, empreinte, sauvegarde, remplacement atomique
├── tests/                     # 16 fichiers de tests Bun (voir 05-development-testing)
├── skills/
│   ├── compagnon/             # SKILL.md, behavior.md, onboarding.md, state-templates.md
│   └── compagnon-review/      # SKILL.md (révision et quiz en chat)
├── dashboard/
│   └── dashboard.html         # page unique servie par le dashboard
├── reference/
│   └── domain-lexicon.md      # vocabulaire pour les domaines non logiciels
├── doc/                       # cette documentation
├── .gitignore                 # node_modules/, *.log, .DS_Store
├── package.json               # nom, export, scripts typecheck/test
├── tsconfig.json              # TypeScript strict, ESNext, noEmit
├── LICENSE
└── THIRD-PARTY-NOTICES.md     # ports MIT (vibe-wise, learn-with-claude)
```

`.git/` et `node_modules/` sont omis. Aucun autre fichier source n'existe à ce commit ; `doc/` est créé par cette documentation.

## Installation et chargement

Le plugin se charge comme un paquet local OpenCode V2 :

1. **Déclaration dans la configuration** : ajouter `"plugins": ["./compagnon"]` à la configuration OpenCode, avec le chemin qui pointe vers ce dossier, puis exécuter `/reload`.
2. **Variante shim** : pour l'auto-découverte par projet, créer `.opencode/plugins/compagnon.ts` **hors de ce dépôt**. Le shim fait deux lignes et se contente de ré-exporter l'export par défaut de `compagnon/src/index.ts` ; il n'est pas versionné ici. Puis `/reload`.

`config.dashboard` est lu une seule fois au `setup` : modifier `~/.compagnon/config.json` (port, `autoOpen`) nécessite aussi `/reload`. Le gate est toujours initialisé OFF et vit en mémoire ; `config.gate` n'alimente pas son état.

## Démarrage

- **`/compagnon learn`** : point d'entrée pédagogique. La commande renvoie le prompt avec le skill `compagnon` attaché ; elle ne crée aucun fichier à elle seule.
- **Checkpoints** : le skill pilote Build → Design → Implementation. La question native `question` est utilisée quand elle est disponible ; l'option exacte **`Implement this step`** approuve l'étape. `Confirm and continue`, `Discuss`, le texte libre et `Type something.` n'approuvent pas (détail : [02](02-commands-tools-question.md)).
- **Gate** : **off par défaut**. `/compagnon gate on` l'arme ; `/compagnon ship [minutes] <raison>` ouvre une fenêtre temporaire ; `/compagnon gate off` le désarme. Dans le câblage livré, une approbation d'étape passe par le builder, pas par un budget d'écriture du parent (détail : [04](04-gate-builder-security.md)).
- **Dashboard** : jamais démarré au `setup`. `/compagnon dashboard on|off` est explicite ; le serveur écoute en loopback sur le port `4747` par défaut et ouvre le navigateur au démarrage si `config.dashboard.autoOpen` est vrai (défaut).
- **État** : `.compagnon/profile.md`, `progress.md`, `project-map.md` dans le projet ; le deck et les concepts sont globaux dans `~/.compagnon/`.
- **`/compagnon status`** : résume gate, budget, ship, dashboard, état découvert, décision pendante, mode et niveau.

La liste exhaustive des sous-commandes et outils est dans [02](02-commands-tools-question.md).

## Phases

| Phase | Contenu | Statut |
|---|---|---|
| 0 | Socle : `Plugin.define`, skills, commande `/compagnon`, cleanup | Livrée |
| 1 | Restauration au contexte, instructions de compaction, rapport des réponses du dashboard | Livrée |
| 2 | `question` native, approbation exacte du checkpoint Implementation, dédup | Livrée |
| 3 | Outils `compagnon_lesson`, `compagnon_items`, `compagnon_answer` et sous-commandes | Livrée |
| 4 | Gate de permissions deny-only, `gate`/`ship`/`level`/`mode`/`status` | Livrée |
| 5 | Capture de tour : mutations, quiz présentés, étape approuvée, concepts, build log, rappel des cartes dues | Livrée |
| 6 | Builder `compagnon-builder` : session enfant, diff, rapport DATA au parent | Livrée |
| 7 | Dashboard explicite `on/off`, sans démarrage automatique | Livrée |
| 8 | `/compagnon off/on` total, mémoire seulement | Livrée |
| 9 | TUI | Non faite |

## Limites connues

- **`question` runtime non prouvé** : les tests simulent les événements ; le résultat réel de l'outil `question` peut ne pas exposer `Implement this step`. Dans ce cas, seul `form.replied` peut approuver, jamais `execute.after` seul.
- **Shape-check fail-open** : aux niveaux ≥ 3, si la charge de permission ne contient aucun canal de texte ajouté (`content`, `text`, `edits`), le contrôle de forme laisse passer ; le gate reste appliqué, mais la protection « corps réservés » n'est pas garantie.
- **Builder = DATA, pas confiance** : le rapport du builder est injecté comme données, borné (20 fichiers / 50 k caractères de diff, 20 k de texte) et doit être validé par l'apprenant. La session enfant contourne volontairement le gate et tous les hooks d'apprentissage.
- **Cleanup best-effort** : le cleanup abandonne les souscriptions, vide les buffers et retire les sessions enfants sans attendre ; un arrêt brutal peut laisser des sessions enfants non retirées.
- **`config.builder` ignoré** : la valeur `auto|hc|subagent` est lue et validée, mais le câblage utilise toujours le builder subagent natif ; `hc` ne change rien, et `mode inline` ne change pas le builder non plus.
- **Skills/reference non re-rédigés** : `skills/compagnon/SKILL.md` garde le vocabulaire pi (`pi`, `fffind`, `/skill:compagnon`) et annonce une sous-commande `builder` absente du code ; `reference/domain-lexicon.md` reste le texte du paquet.
- **Off mémoire seulement** : `/compagnon off` n'est pas persisté ; un restart ou `/reload` remet la session en mode normal.
- **Le gate n'est pas une frontière absolue** : `codemode` passe toujours, les tools inconnus échouent en open et l'analyse bash est heuristique (faux positifs et faux négatifs assumés). Il couvre les mutations de fichiers, pas les signaux de processus.

## Pour aller plus loin

- Architecture et flux : [01-architecture.md](01-architecture.md)
- Commandes, outils et question : [02-commands-tools-question.md](02-commands-tools-question.md)
- État, capture, deck et dashboard : [03-state-capture-dashboard.md](03-state-capture-dashboard.md)
- Gate, builder et sécurité : [04-gate-builder-security.md](04-gate-builder-security.md)
- Développement et tests : [05-development-testing.md](05-development-testing.md)
