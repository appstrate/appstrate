# Webhooks Module

The `webhooks` module sends signed HTTP callbacks to a subscriber's URL when something happens to a run or a stored credential. It follows the Standard Webhooks specification (HMAC-SHA256 signing, secret rotation, retries, delivery history).

The user guide, [`docs/site/features/webhooks.mdx`](../../../../../docs/site/features/webhooks.mdx), owns the event list, the envelope, signature verification, retry delays, secret rotation and rate limits. This page covers how the module is built.

## Routes and tables

Routes live under `/api/webhooks` (`routes.ts`): create, list, read, update, delete, `POST /{id}/test`, `POST /{id}/rotate` and `GET /{id}/deliveries`.

| Table                | Purpose                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------- |
| `webhooks`           | Subscription rows (URL, event list, secret, optional package filter, payload mode, enabled flag, org + space). |
| `webhook_deliveries` | One row per delivery attempt with status code, latency, error, attempt count.                                  |

Both tables live in the **core** schema (`packages/db/src/schema/webhooks.ts`) and migrate with core. The module owns no tables, per the contract in [`../README.md`](../README.md). Deleting a space deletes its webhooks. Deleting a package switches off the webhooks limited to it (`apps/api/src/services/package-webhooks.ts`) and leaves their filter as it is (`package_id` is not a foreign key).

## Space scoping

A webhook has a `level`: `space` (one space) or `org` (every space of the organization).

- `/api/webhooks` is not in core's `SPACE_SCOPED_PREFIXES`, so `X-Space-Id` is optional. When the request names a space (header or credential), the router enters it itself.
- A `spaceId` in a body or query is checked against the caller's organization (`assertSpaceBelongsToOrg`), and the permission is judged in that space.
- A credential pinned to a space reaches only that space's webhooks. One confined to several spaces never reaches org-level webhooks.

## Permissions

Two resources, one per level: an org-level webhook fires for every space, so it is not the same grant as administering one space's subscriptions.

| Resource       | Level | Granted to                 |
| -------------- | ----- | -------------------------- |
| `webhooks`     | space | presets `admin`, `builder` |
| `org-webhooks` | org   | org roles `owner`, `admin` |

Both carry `read`, `write`, `delete`. Only `webhooks` can be put on an API key: a key never reaches an org-level webhook. `operator` and `viewer` have no access.

Every route picks its resource from the webhook's own level: the `level` field of the create body, the stored row's `level` everywhere else. `GET /api/webhooks` spans both levels and drops the rows whose level the caller cannot read.

## Events listened to

| Module event                    | Delivery event                                                                                   | Note                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `onRunStatusChange`             | `run.started`, `run.success`, `run.input_required`, `run.failed`, `run.timeout`, `run.cancelled` | One per run lifecycle transition; none for a chat message (`messageSessionId` set) |
| `onRunConnectionMissing`        | `run.connection_missing`                                                                         | Refused launch; no run row                                                         |
| `onCredentialNeedsReconnection` | `credential.needs_reconnection`                                                                  | A stored credential died                                                           |

Each matching subscription (enabled, event listed, package filter matching) gets its own job, so delivery is asynchronous and isolated.

### `integrationsUnbound` on `run.started`

When the run recorded its connection resolution, `run.started` carries one `{ integrationPackageId, code, source? }` per declared integration that the run starts without, or serves without a credential. It is `[]` when every one is bound. `code` is the resolver's warning code:

- `not_connected` (never `integration_served_without_connection` on a remote run, whose runner calls no server without a credential);
- `must_choose_connection`, `auth_key_mismatch`, `integration_not_active`, `integration_transport_unsupported`;
- `integration_unbound`, with `source`, the layer that chose no connection;
- `integration_served_without_connection`, for an optional connection with none in reach.

`run.connection_missing` fires only when a launch is refused (a `required` integration). A run that starts degraded shows through this field only.

## Delivery worker

The `webhook-delivery` queue (BullMQ, or in-memory without Redis) is processed by `processDelivery` in `service.ts`: it signs the envelope, POSTs it, records the attempt and schedules retries on a fixed schedule, 8 attempts in total. SSRF protection runs on every delivery URL.

## Disabling the module

The module contributes `features.webhooks: true`. Removing `webhooks` from `MODULES` has these effects:

- `/api/webhooks` and its sub-routes answer 404;
- core still emits the events, with no listener;
- no delivery worker runs;
- existing `webhooks` and `webhook_deliveries` rows stay in the database, unused;
- the web app renders no webhook pages or sidebar links.
