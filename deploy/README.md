# deploy — the production deployment

The compose file that runs `app.appstrate.com`. **No product code lives here**: `docker-compose.yml` pulls published images and builds nothing.

The billing module (`packages/module-billing`) ships inside `ghcr.io/appstrate/appstrate` and stays inactive until `MODULES` names it. One image and one tag are enough, so the deployment is one file in this repository.

Staging deploys this same file, from `main`, on every merge: `docs/deployment/STAGING.md`.

## Layout

|                      |                                                                      |
| -------------------- | -------------------------------------------------------------------- |
| `docker-compose.yml` | every service; Appstrate images are pinned to `${APPSTRATE_VERSION}` |
| `.env.example`       | the variables the compose reads, for a raw `docker compose`          |

## This is not the self-hosting example

`examples/self-hosting/docker-compose.yml` teaches a stock install. The two files overlap and are deliberately **not** merged:

|                 | `deploy/`                                  | `examples/self-hosting/`                                 |
| --------------- | ------------------------------------------ | -------------------------------------------------------- |
| project `name:` | `appstrate-prod`                           | `appstrate`                                              |
| services        | `appstrate-postgres`, `appstrate-minio`, … | `postgres`, `minio`, …                                   |
| networks        | none (Coolify supplies one)                | `appstrate-data` (`internal: true`) + `appstrate-public` |

Two reasons:

- Coolify's `docker_compose_domains` maps **these** service names to `app.appstrate.com` and `storage.appstrate.com`. Renaming a service deletes its routing.
- An `internal: true` network on `appstrate` would cut its access to the model providers.

Carry a change that belongs in both files across by hand.

## Upgrading

1. Set `APPSTRATE_VERSION` to the release tag **without the `v`** (`1.0.0-beta.77`, not `v1.0.0-beta.77`).
2. Redeploy.

### What a redeploy does

1. `appstrate-migrate` runs the platform's schema migrations.
2. `appstrate-data-scripts` exits at once. Only with `MIGRATIONS_DATA_SCRIPTS=apply-disposable-data`
   does it apply the pending one-off data scripts. That setting is for staging only
   (`docs/deployment/STAGING.md`).
3. The application starts. It only checks the schema (`MIGRATIONS_ON_BOOT=verify`) and refuses to
   boot while a migration is pending.

`@appstrate/module-billing` migrates its own `ee_*` tables when it initializes.

**A release is not always an image swap.** It can bring migrations that cannot be replayed, one-off
data scripts, or environment variables that must change at a given moment. Such a release says so in
`CHANGELOG.md`, and the procedure is in **`scripts/migration/README.md`**. Read it before you change
the version. This file does not replace it.

### A release with data scripts

A redeploy migrates and starts in one step, so it cannot run data scripts between the two.

1. Stop the application container.
2. From the new image, which ships `scripts/migration/`, run the migrations against the resource's
   database, then the scripts.
3. Set `APPSTRATE_VERSION` and redeploy. The migrate service then finds nothing pending.

Run the image in the network namespace of the resource's database container. That container is
labelled `com.docker.compose.project=<resource-uuid>` and
`com.docker.compose.service=appstrate-postgres`. Give it the environment of the stopped application
container: a script checks the platform's whole environment schema when it opens the database, so
`DATABASE_URL` alone fails before connecting. That `DATABASE_URL` must name that postgres.

**Never do this with a bare `docker compose` from a checkout of this directory.** Coolify ignores
`name:` (see below), so such a run creates an empty `appstrate-prod_pgdata`, migrates it and reports
success, while the scripts never touch production.

```sh
docker run --rm --network container:<postgres container> \
  --env-file <(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' <app container>) \
  ghcr.io/appstrate/appstrate:<version> bun scripts/migration/<script>.ts
```

Run the migrations the same way, with `bun packages/db/src/migrate.ts`. `scripts/migration/README.md` says which scripts a release needs and in what order. The release runbook holds the exact commands.

## Production

Coolify deploys it as a single `dockercompose` application resource. Its UUID is deliberately not written here: it names the volumes, and a stale one is worse than none. Read it from the resource.

Each of these is easy to break:

### Volumes and names

- **The volumes are keyed on the Coolify resource UUID**: `<uuid>_pgdata`, `<uuid>_redisdata`, `<uuid>_miniodata`. Coolify passes `--project-name <uuid>`, which overrides this file's `name:`.
  - Pointing an existing resource at another repository moves no data.
  - A new resource starts with empty volumes, however faithfully you copy this file. Creating one is a data migration, not a configuration change.

- **`name:` does nothing under Coolify and matters outside it.** A raw `docker compose` run keys its volumes on it. It is `appstrate-prod` because `examples/self-hosting/docker-compose.yml` already uses `appstrate`, and two compose files with one project name share their volumes.
- **Do not rename the keys under `volumes:`.** `<uuid>_pgdata` comes from the key `pgdata`, so renaming it orphans the volume instead of renaming it.
- **`<uuid>_miniodata` must be owned by `65532:65532`.** `appstrate-minio` runs as that uid. On root-owned files (written by an image that ran as root, or restored as root) it crash-loops with `FATAL Unable to initialize backend: Unable to write to the backend`, and the deploy never becomes healthy. The compose file cannot override this: re-own the volume. Stop the application in Coolify, then on the server snapshot the volume, re-own it, and deploy.

  ```sh
  docker volume create <uuid>_miniodata_backup
  docker run --rm -v <uuid>_miniodata:/from:ro -v <uuid>_miniodata_backup:/to \
    --user 0 --entrypoint cp cgr.dev/chainguard/minio@sha256:bd014394a80898e68c149f2311fdf8d5a2c2f3bb2c33b9327ae6d02b4b065ae1 -a /from/. /to/
  docker run --rm -v <uuid>_miniodata:/data --user 0 --entrypoint chown \
    cgr.dev/chainguard/minio@sha256:bd014394a80898e68c149f2311fdf8d5a2c2f3bb2c33b9327ae6d02b4b065ae1 -R 65532:65532 /data
  ```

### Environment variables

- **Coolify injects every variable configured on the resource into every service**, whatever the `environment:` blocks list. Production's contract is therefore `.env.example`. The `environment:` blocks serve a raw `docker compose` run only, so a variable missing from them can go unnoticed here for months.

- **Never write a bare name in an `environment:` block.** Coolify rewrites `- FOO` into `FOO: ''`, so the variable is set to an empty string instead of being left unset. `verify:compose-defaults` refuses a bare name. The operator's variables arrive through `env_file`.

- **`MODULES` is required and has no default.** The compose file reads it as `${MODULES:?}`: a raw `docker compose` refuses to start without it, and Coolify documents that form as blocking the deploy until a value is entered. Set it on the resource with `@appstrate/module-billing` included, because the code's default list has no billing. Its Stripe keys are then required (`.env.example` lists them).

- **After a deploy, check what Coolify ran.** It rewrites the compose file before running it. Read `/data/coolify/applications/<uuid>/docker-compose.yaml` on the server: `MODULES` must be there with the resource's value, `@appstrate/module-billing` included.

- **Coolify regenerates `.env` from the resource's own environment configuration on every deploy.** A value written into the file on the server is lost at the next one. Edit the variables in Coolify, never the file.

### Routing and redeploys

- **`APP_URL` must be fetchable from the internet, and its origin must not move casually.** Integration authorization servers fetch an instance document under it, and changing its origin forces some integration connections to be reconnected. Behind an access proxy, IP allow-list or split DNS, set `INTEGRATION_OAUTH_CIMD=off`; see `docs/ENV.md`.

- **`watch_paths` is set to this directory.** Without it, a push anywhere in the monorepo would redeploy production — and a deploy is not free: it re-pulls every image and restarts the whole stack. If you change `docker_compose_location`, change `watch_paths` in the same edit.

## Rollback

If the release was only an image swap, set `APPSTRATE_VERSION` back and redeploy.

If it applied migrations, the older build does not match the schema, and rolling back the application alone is unsupported. Restore the dump taken before the deployment. The runbook says which case a release is.

No configuration change goes back to the deployment this one replaced: it was another Coolify resource with its own volumes. Use those volumes if they still exist, otherwise the dump taken before the migration. Keep both until a full release has gone out on this resource without incident.
