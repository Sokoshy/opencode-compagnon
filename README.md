# opencode-compagnon

Port OpenCode V2 de [`pi-compagnon`](https://github.com/Sokoshy/pi-compagnon) : apprendre en construisant un vrai projet. L'apprenant conçoit et valide, l'IA écrit le code, et un dial 0–5 règle la répartition.

Le plugin fournit :

- des checkpoints **Build / Design / Implementation** avec approbation explicite ;
- un **gate** optionnel, par session, qui bloque les écritures tant qu'une étape n'est pas approuvée ;
- un **dashboard local** (leçons, quiz, flashcards SM-2, progression) ;
- un **deck SM-2 global** par harnais ;
- une **capture** mécanique du travail effectué, sans LLM ni paraphrase ;
- un **builder** configurable, avec worktree Git jetable optionnel.

## État

- Phases 0 à 8 livrées.
- `bun run typecheck` : OK.
- `bun test` : **349 pass, 0 fail, 18 fichiers**.

## Installation

Ajouter le plugin à la configuration OpenCode (`~/.config/opencode/opencode.jsonc` ou la config du projet), puis `/reload` :

```jsonc
{
  "plugins": ["github:Sokoshy/opencode-compagnon"]
}
```

Pour développer le plugin localement, pointer `plugins` vers ce dossier :

```jsonc
{
  "plugins": ["/home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon"]
}
```

## Développement

```sh
bun install
bun run typecheck
bun test
```

## Commandes utiles

```text
/compagnon status                    # état de la session, dashboard, deck, builder
/compagnon dashboard open            # démarre le dashboard et ouvre le navigateur
/compagnon model <provider/model>    # modèle du builder
/compagnon worktree auto|on|off      # worktree Git jetable pour le builder
/compagnon level 0..5                # niveau d'autonomie
/compagnon mode sidecar|inline|light|off
/compagnon gate on|off
/compagnon pause | resume
```

## État sur disque

| Où | Quoi |
|---|---|
| `~/.compagnon/opencode/` | `learner.md` (profil global), `config.json`, `deck.json`, `concepts.json` — global à OpenCode |
| ``<projet>/.compagnon/`` | `profile.md` (profil projet), `progress.md`, `project-map.md`, `backups/` — local au projet |

Le profil global `learner.md` contient l'expérience, l'objectif global et les préférences par défaut ; il est réutilisé par tous les projets. Le profil projet contient la situation, la stack, la familiarité avec le code, le scope et le domaine. Les préférences globales peuvent être surchargées dans un projet. Comme le deck, `learner.md` est isolé par harnais : pour partager le profil entre OpenCode et Pi, synchronise les deux fichiers manuellement.

L'état global est isolé de `pi-compagnon` (`~/.compagnon/pi/`). Au premier démarrage, `config.json`, `deck.json` et `concepts.json` sont copiés une seule fois depuis l'ancien `~/.compagnon/`, qui reste intact. Le `.compagnon/` du projet reste partagé : même apprenant, un harnais à la fois.

## Documentation

Toute la documentation est dans [`doc/`](doc/README.md) :

- [Vue d'ensemble](doc/00-overview.md)
- [Architecture](doc/01-architecture.md)
- [Commandes, outils et question](doc/02-commands-tools-question.md)
- [État, capture et dashboard](doc/03-state-capture-dashboard.md)
- [Gate, builder et sécurité](doc/04-gate-builder-security.md)
- [Développement et tests](doc/05-development-testing.md)
- [Journal des fixes](doc/06-review-fixes.md)

## Licence

MIT — voir [LICENSE](LICENSE) et [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
