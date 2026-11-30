# Documentation compagnon

Port OpenCode V2 de `pi-compagnon` : apprentissage par construction, checkpoints Build/Design/Implementation, gate de permissions, dashboard local et répétition espacée SM-2.

## Index

| Fichier | Contenu |
|---|---|
| [00-overview.md](00-overview.md) | But, cible technique, arborescence réelle, chargement, démarrage, tableau des phases et limites connues. |
| [01-architecture.md](01-architecture.md) | Découpage de `src/`, rôles des modules purs et des gluons, flux `setup` → hooks/événements → cleanup. |
| [02-commands-tools-question.md](02-commands-tools-question.md) | Commande `/compagnon` et sous-commandes, outils `compagnon_*`, contrat de `question` et règle d'approbation exacte. |
| [03-state-capture-dashboard.md](03-state-capture-dashboard.md) | Découverte de `.compagnon/`, restauration, capture de tour, deck/concepts SM-2 et dashboard HTTP local. |
| [04-gate-builder-security.md](04-gate-builder-security.md) | Gate deny-only, exemptions de chemins, analyse bash, shape-check des niveaux ≥ 3, builder subagent et invariants de sécurité. |
| [05-development-testing.md](05-development-testing.md) | Prérequis Bun/TypeScript, lancement des tests et du typecheck, conventions et checklist de vérification. |

## État du projet

- **Phases 0 à 8 livrées** : socle plugin, restauration, `question`, outils d'apprentissage, gate, capture, builder, dashboard, off/on.
- **Phase 9 (TUI) non faite** : aucune interface terminal dédiée dans ce dépôt.

## Vérification rapide

```sh
cd /home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon
bun run typecheck
bun test
```

Au commit documenté, `bun run typecheck` passe et `bun test` rapporte 248 tests réussis sur 16 fichiers.

## Dépôt local

[compagnon](../) — `/home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon`

## Portée de ces documents

Ces documents décrivent le code au commit `a222fb0` (`feat: port pi-compagnon to OpenCode V2`). La documentation elle-même est ajoutée dans un commit séparé. En cas d'écart, le code fait foi.
