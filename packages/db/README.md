# @appstrate/db

The database and authentication layer of the Appstrate platform: the Drizzle schema, the
migrations, the database client and the Better Auth configuration.

It runs on PostgreSQL, or on PGlite (embedded Postgres) when `DATABASE_URL` is unset.

## Exports

| Import                               | Content                                                                          |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| `@appstrate/db/schema`               | The Drizzle schema: tables and enums                                             |
| `@appstrate/db/run-status`           | The terminal and active run statuses. Imports nothing                            |
| `@appstrate/db/pricing-status`       | The `pricing_status` values (`priced`, `partial`, `unpriced`). Imports nothing   |
| `@appstrate/db/worst-pricing-status` | SQL for the pricing status of a sum: the worst status of its rows                |
| `@appstrate/db/client`               | The `db` instance, and `listenClient` for LISTEN/NOTIFY                          |
| `@appstrate/db/conversation-runs`    | The ids of a chat conversation's runs, child runs included                       |
| `@appstrate/db/core-migrations`      | Applies the platform's migrations, at boot and in the standalone migrator        |
| `@appstrate/db/advisory-lock`        | Runs work under a session advisory lock                                          |
| `@appstrate/db/auth`                 | Better Auth: email and password, Google, GitHub, Microsoft, magic links          |
| `@appstrate/db/auth-policy`          | Signup and platform-admin rules driven by `AUTH_*` variables. No database access |
| `@appstrate/db/password-policy`      | Minimum and maximum password length. Imports nothing                             |
| `@appstrate/db/bootstrap-org`        | Creates the first organization for `AUTH_BOOTSTRAP_OWNER_EMAIL`, once            |
| `@appstrate/db/ids`                  | Mints prefixed row ids (`prefixedId`) and defines the space id shape             |
| `@appstrate/db/provision-org`        | Creates a membership, default space and personal space in one transaction        |
| `@appstrate/db/storage`              | File storage                                                                     |
| `@appstrate/db/notify`               | PostgreSQL notification helpers                                                  |
| `@appstrate/db/errors`               | Recognises constraint violations, on both drivers                                |
| `@appstrate/db/pg-safe`              | `toPgSafe`: replaces the characters Postgres refuses in `text` and `jsonb`       |
| `@appstrate/db/logger`               | The package's logger                                                             |
| `@appstrate/db/encrypted-columns`    | Every encrypted column, and how many rows use each key id. No database access    |

## Usage

```typescript
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";
import { eq } from "drizzle-orm";

const rows = await db.select().from(packages).where(eq(packages.orgId, orgId));
```

## Migrations

```sh
bun run db:generate   # Generate a migration from schema changes
bun run db:migrate    # Apply pending migrations
```

The platform also applies pending migrations when it boots.

### Folding old migrations

The PR that raises the upgrade floor can fold every migration under that floor into one baseline
(`docs/NO_TRANSITIONAL_CODE.md`, "How to retire", step 4):

```sh
DATABASE_URL=postgres://… bun run db:squash v1.0.0-beta.75   # the release tag of the new floor
```

It needs:

- a Postgres 16 server where the role may create databases;
- `pg_dump` 16 or later in the `PATH`.

Before it rewrites `drizzle/`, it checks three things. A fresh install ends on the schema of the
current chain. So does an upgrade from that release. A database below the floor is refused.

It then lists the files that still name a folded migration. The baseline comes from the migration
chain, so it cannot show what an old database is missing. Compare production with
`scripts/schema-catalog.sql` before you release it.

## Schema drift

`drizzle/0000_init.sql` is a squash. A database created before it, production included, never ran it.
Something the squash introduced can therefore exist in the schema and in every new database, and be
missing from that one.

**Before any `DROP INDEX`, check the index that remains on the live database.** The TypeScript schema
and `0000_init.sql` are not evidence.

```sh
DATABASE_URL=postgres://… bun scripts/check-index-drift.ts
```

`DATABASE_URL` is the only input, so the check also runs from a jump host. Always pass it on the
command line: Bun loads a `.env` from the working directory, and from the repository root you could
check your own development database by mistake.

### What it compares

The script reads the last migration the database applied, and compares against the snapshot of that
migration. A database that has not run a pending release is not reported as missing it. Pending
migrations are named in the output.

| Object  | Compared by      | Not compared                                                       |
| ------- | ---------------- | ------------------------------------------------------------------ |
| Indexes | name             | the definition: other columns, a lost predicate or lost uniqueness |
| Columns | name, `NOT NULL` | the type                                                           |

Indexes and columns that the database has and the snapshot does not never fail the run. They are
listed as possible reverse drift. Indexes owned by a constraint count as expected.

### Exit code

Exit 1 means one of two things:

- something declared is absent;
- the check could not run, and the message starts with `Cannot check`. The database has no migration,
  or its last one matches no journal entry.

A connection or authentication failure shows the driver's error.

### Why nothing checks this at boot

Production is known to predate `0000_init.sql`. A check at boot would refuse to start the platform
over drift that is already live. A person decides what to do with the exit code.

Two other checks do not cover this case. Better Auth's adapter compares its expectations with the
Drizzle schema object, not with the database. `apps/api/test/unit/migration-schema-parity.test.ts`
replays the migrations into a new PGlite, so it cannot see a database that never ran the squash.

## Dependencies

- `drizzle-orm`, `postgres`, `@electric-sql/pglite`: ORM and database drivers
- `better-auth`, `nodemailer`: authentication and its email
- `@aws-sdk/client-s3` and related packages: file storage
- `@appstrate/core`, `@appstrate/afps-shared`, `@appstrate/env`, `@appstrate/emails`
