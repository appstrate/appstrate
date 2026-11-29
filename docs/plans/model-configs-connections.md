# Modèles — configurations et connexions

Statut : **implémenté** (#2453, issue #2451). Le modèle de données, la résolution au run et les
rôles vivent dans le schéma (`packages/db/src/schema/organizations.ts`), `docs/site/integrations/llm-models.mdx`,
`docs/architecture/MODEL_ALIASES.md` et `apps/web/DESIGN_SYSTEM.md` ; ce fichier ne garde que ce qui
n'est écrit nulle part ailleurs.

## Questions ouvertes (non revalidées avec Olivier)

- **Q2 — plusieurs connexions d'org par configuration.** Autorisées, sans ordre réglable (clé API +
  abonnement sur Anthropic l'exige déjà) ; pas d'écran de priorité.
- **Q3 — portée.** Les configurations restent au niveau organisation.
- **Q4 — réglage fin perdu.** Avant, un admin pouvait lier Sonnet à la clé d'org et laisser Opus
  « chacun sa clé ». Maintenant la connexion d'org sert tous les modèles de la configuration : Opus
  passe sur la facture de l'org. Accepter, ou ajouter un drapeau par modèle « connexions perso
  seulement ». Le comptage des organisations concernées n'a pas été fait : le rapport du script `0062`
  liste le changement de service par modèle.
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

## Script `0062` (`scripts/migration/0062-model-configs.ts`)

Une configuration par (org, famille) ou par (org, fournisseur, endpoint) ; rattache clés et modèles,
fusionne les doublons non aliasés, pose `provided_by`, liste les connexions perso inutilisées et vérifie
avant/après la connexion résolue par modèle. Il rapporte aussi les champs perdus à la fusion et les
configurations créées sur un endpoint que personne n'a choisi.

## Risques

| Risque                                                            | Parade                                                     |
| ----------------------------------------------------------------- | ---------------------------------------------------------- |
| Fusion de doublons qui repointe mal un agent ou une planification | lecture seule d'abord, vérification avant/après par modèle |
| Facture d'org qui gonfle sans bruit (Q4)                          | compter avant de décider ; sinon drapeau par modèle        |
| Preview bloqué par la garde des scripts de données                | lancer le script sur le preview dans la même fenêtre       |
| Module `claude-code` retiré : connexions inertes                  | la configuration survit, connexions marquées indisponibles |
| Rouge CI masqué en local (tier 0 saute les modules Postgres)      | labels `integration` + `e2e`                               |
