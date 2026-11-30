# Modèles — configurations et connexions

Statut : **implémenté** (#2453, issue #2451). Le modèle de données, la résolution au run et les
rôles vivent dans le schéma (`packages/db/src/schema/organizations.ts`), `docs/site/integrations/llm-models.mdx`,
`docs/architecture/MODEL_ALIASES.md` et `apps/web/DESIGN_SYSTEM.md` ; ce fichier ne garde que ce qui
n'est écrit nulle part ailleurs.

## Décisions (2026-11-29, relecture de #2451)

- **Abonnements d'organisation** : statu quo. Un abonnement (Claude Pro/Max, ChatGPT) reste accepté comme
  connexion d'organisation et classé avant une clé API ; le risque (conditions grand public d'Anthropic)
  est connu et accepté, documenté en avertissement opérateur (`SUBSCRIPTION_COMPLIANCE.md`, `llm-models.mdx`).
- **Pas d'interrupteur d'organisation « interdire les connexions personnelles »** : une configuration
  « Chaque membre » n'existe que si un admin la crée (`models:write`).
- **Appels sans humain** (planification, clé API, utilisateur final) : payés par l'organisation seule,
  jamais par le créateur de la planification ; une configuration `members` les refuse
  (`409 model_credential_required`).
- **Changement de côté organisation → membres** : refusé tant que la configuration porte des connexions
  d'organisation, des alias ou le modèle par défaut ; sinon permis, avec un avertissement du dialogue
  « Changer qui fournit la connexion » chiffré par `pinned_agent_count` et `pinned_schedule_count`.

## Questions ouvertes (non revalidées avec Olivier)

- **Q2 — plusieurs connexions d'org par configuration.** Autorisées, sans ordre réglable (clé API +
  abonnement sur Anthropic l'exige déjà) ; pas d'écran de priorité.
- **Q3 — portée.** Les configurations restent au niveau organisation.
- **Q4 — réglage fin par modèle.** Résolu sans drapeau : une organisation peut avoir plusieurs
  configurations d'une même famille, chacune avec son côté (Sonnet fourni par l'org, Opus par chaque
  membre). Le rapport du script `0062` liste quand même le changement de service par modèle.
- **Q5 — clés de permission.** Les clés RBAC existantes (`models:*`, celles des identifiants) sont
  gardées pour ne pas réécrire les rôles.

## Reste à faire (rien n'est dans #2453)

1. Renommer `model_provider_credentials` → `model_connections` (table, services, routes, types) :
   mécanique, seul dans sa PR.
2. Seconde migration, à la release qui suit le script `0062` (garde de démarrage
   `PENDING_DATA_SCRIPTS`) : `config_id NOT NULL` sur les identifiants, modèles et appairages, puis
   suppression de `model_provider_credentials.base_url_override`, `org_models.provider_id` et
   `org_models.credential_id`.
3. Passe `/audit-legacy` jusqu'à convergence.
4. Avant le déploiement : répéter le script `0062` en dry run sur un dump de production restauré et lire
   le rapport de bascule de facturation (`UNSERVED PERSONAL CONNECTION`).

## Script `0062` (`scripts/migration/0062-model-configs.ts`)

Crée une configuration par (org, famille) ou par (org, fournisseur, endpoint) ; rattache clés et modèles,
fusionne les doublons non aliasés, pose `provided_by`, liste les connexions perso inutilisées et vérifie
avant/après la connexion résolue par modèle. Il rapporte aussi les champs perdus à la fusion et les
configurations créées sur un endpoint que personne n'a choisi.

## Risques

| Risque                                                            | Parade                                                     |
| ----------------------------------------------------------------- | ---------------------------------------------------------- |
| Fusion de doublons qui repointe mal un agent ou une planification | lecture seule d'abord, vérification avant/après par modèle |
| Facture d'org qui gonfle sans bruit (Q4)                          | rapport `0062` ; une 2ᵉ configuration côté membres         |
| Preview bloqué par la garde des scripts de données                | lancer le script sur le preview dans la même fenêtre       |
| Module `claude-code` retiré : connexions inertes                  | la configuration survit, connexions marquées indisponibles |
| Rouge CI masqué en local (tier 0 saute les modules Postgres)      | labels `integration` + `e2e`                               |
