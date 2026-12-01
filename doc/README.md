# Documentation compagnon

Port OpenCode V2 de `pi-compagnon` : apprentissage par construction, checkpoints Build/Design/Implementation, gate de permissions, dashboard local et répétition espacée SM-2.

## Index

| Fichier | Contenu |
|---|---|
| [00-overview.md](00-overview.md) | But, cible technique, arborescence réelle, chargement, démarrage, tableau des phases et limites connues. |
| [01-architecture.md](01-architecture.md) | Découpage de `src/`, rôles des modules purs et des gluons, flux `setup` → hooks/événements → cleanup. |
| [02-commands-tools-question.md](02-commands-tools-question.md) | Commande `/compagnon` et sous-commandes (dont `worktree auto\|on\|off`), outils `compagnon_*`, contrat de `question` et règle d'approbation exacte. |
| [03-state-capture-dashboard.md](03-state-capture-dashboard.md) | Découverte de `.compagnon/`, restauration, capture de tour, deck/concepts SM-2 et dashboard HTTP local. |
| [04-gate-builder-security.md](04-gate-builder-security.md) | Gate deny-only par session, exemptions de chemins, analyse bash, shape-check des niveaux ≥ 3, builder subagent (mode main ou worktree) et invariants de sécurité. |
| [05-development-testing.md](05-development-testing.md) | Prérequis Bun/TypeScript, lancement des tests et du typecheck, conventions, état Git et checklist de vérification. |
| [06-review-fixes.md](06-review-fixes.md) | Journal des findings de review : finding → correctif → test, et limites restantes. |

## État du projet

- **Phases 0 à 8 livrées** : socle plugin, restauration, `question`, outils d'apprentissage, gate, capture, builder, dashboard, off/on.
- **Phase 9 (TUI) non faite** : aucune interface terminal dédiée dans ce dépôt.
- **Fixes de review appliqués** sur la branche `main` : gate multi-ressources et par session, shape-check, suivi `form.created`, rapport `takeUnreported` dans `context`, filtre de location, annulation du builder, concurrence/CSP/BUILD du dashboard, sauvegarde de config et reset, tests sandboxés. Le journal détaillé est dans [06-review-fixes.md](06-review-fixes.md).
- **Mode worktree du builder livré** (`src/worktree.ts`, config `builderWorktree: auto|on|off`, `/compagnon worktree`, `status`) : `auto` par défaut quand le profil est actif ; le builder tourne dans un worktree Git jetable, patch appliqué au main **avant** suppression du worktree ; échec d'apply → worktree + patch conservés, aucun code perdu. Cycle, invariants et limites (dépendances absentes, conflit d'apply, tree sale, concurrence) : [04](04-gate-builder-security.md) §8.8.
- **Isolation globale par harnais livrée** : `~/.compagnon/opencode/` pour `config.json`, `deck.json` et `concepts.json` ; migration unique depuis l'ancien `~/.compagnon/` (marqueur `.migrated-opencode`, ancien dossier conservé). Le `.compagnon/` du projet reste partagé.
- **Profil global livré** : `~/.compagnon/opencode/learner.md` (expérience, objectif global, préférences par défaut) réutilisé par tous les projets ; `.compagnon/profile.md` ne garde que le contexte projet et peut surcharger les préférences.

## Vérification rapide

```sh
cd /home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon
bun run typecheck
bun test
```

État vérifié sur `main` : `bun run typecheck` passe et `bun test` rapporte **349 tests réussis sur 18 fichiers** (0 échec).

## Dépôt local

[compagnon](../) — `/home/sokoslay/Documents/Projects/Opencode/Plugins/compagnon`

## Portée de ces documents

Ces documents décrivent le code de la branche `main`, qui part du commit source `a222fb0` (`feat: port pi-compagnon to OpenCode V2`) et des commits de documentation/tests `f242527` et `a313613`. Les correctifs de review sont commités sur `main`. En cas d'écart, le code fait foi.

Le journal [06-review-fixes.md](06-review-fixes.md) est la trace finding → correctif → test ; les limites qui restent réelles y sont listées avec les autres documents. Le mode worktree du builder est documenté selon le contrat visé pendant son implémentation ; en cas d'écart, le code fait foi.
