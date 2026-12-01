// SPDX-License-Identifier: Apache-2.0

/**
 * `scripts/migration/0035-verify-manifest-expressions.ts` on a private PGlite replayed to the
 * current schema: its query reads every org integration draft and published version, and the
 * report lists the expressions the platform does not evaluate, the `{{field}}` placeholders a
 * delivery template leaves as literal text and the injected credentials a run refuses as
 * `exfiltration`, plus three advisories (a scope that is not one token, a `default_tools` entry
 * the integration hides, leaves out of a `remote` source's `tools_policy` or, on a `none` source,
 * does not hold, a secret-named credential field the connect form shows in clear), and nothing
 * for a clean manifest. Every version is gated — a range resolves
 * older ones too — and a system package is not read at all.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { journalPGlite } from "../helpers/journal.ts";
import {
  apiIntegrationManifest,
  remoteIntegrationManifest,
} from "../helpers/integration-manifests.ts";
import {
  STORED_MANIFESTS_QUERY,
  manifestIssues,
  type StoredManifest,
} from "../../../../scripts/migration/0035-verify-manifest-expressions.ts";

const CLEAN = "@acme0035/clean";
const DOWNGRADED = "@acme0035/downgraded";
const BROKEN = "@acme0035/broken";
const UPGRADED = "@acme0035/upgraded";
const SYSTEM = "@acme0035/system";

const apiKeyAuth = (extra: Record<string, unknown>) => ({
  type: "api_key",
  delivery: { http: { in: "header", name: "X-Api-Key", value: "{$credential.api_key}" } },
  ...extra,
});

let pg: PGlite;

beforeAll(async () => {
  pg = await journalPGlite();
  const clean = { auths: { k: apiKeyAuth({ authorized_uris: ["https://api.acme.test/**"] }) } };
  const draft = {
    auths: {
      k: apiKeyAuth({
        authorized_uris: ["https://api.acme.test/**"],
        delivery: { http: { in: "header", name: "X-Api-Key", value: "{$outputs.api_key}" } },
      }),
    },
  };
  const published = { auths: { k: apiKeyAuth({ allow_all_uris: true }) } };
  // A run drops `allow_all_uris` beside a bounded list and serves the list: nothing to refuse.
  const downgraded = {
    auths: {
      k: apiKeyAuth({ allow_all_uris: true, authorized_uris: ["https://api.acme.test/**"] }),
    },
  };
  await pg.query(
    `INSERT INTO packages (id, type, draft_manifest) VALUES ($1, 'integration', $2), ($3, 'integration', $4), ('@acme0035/agent', 'agent', $5), ($6, 'integration', $7)`,
    [
      CLEAN,
      JSON.stringify(clean),
      BROKEN,
      JSON.stringify(draft),
      JSON.stringify(published),
      DOWNGRADED,
      JSON.stringify(downgraded),
    ],
  );
  await pg.query(
    `INSERT INTO packages (id, type, source, draft_manifest) VALUES ($1, 'integration', 'local', $2), ($3, 'integration', 'system', $4)`,
    [UPGRADED, JSON.stringify(clean), SYSTEM, JSON.stringify(published)],
  );
  await pg.query(
    `INSERT INTO package_versions (package_id, version, integrity, artifact_size, manifest) VALUES ($1, '1.0.0', 'sha256-x', 1, $2), ($3, '1.0.0', 'sha256-x', 1, $2), ($3, '2.0.0', 'sha256-x', 1, $4), ($5, '1.0.0', 'sha256-x', 1, $2)`,
    [BROKEN, JSON.stringify(published), UPGRADED, JSON.stringify(clean), SYSTEM],
  );
  await pg.query(
    `INSERT INTO package_dist_tags (package_id, tag, version_id)
     SELECT package_id, 'latest', id FROM package_versions
      WHERE (package_id, version) IN (($1, '1.0.0'), ($2, '2.0.0'), ($3, '1.0.0'))`,
    [BROKEN, UPGRADED, SYSTEM],
  );
}, 300_000);

afterAll(async () => {
  await pg.close();
});

describe("0035 — stored manifests the release refuses", () => {
  it("lists unevaluable expressions and credentials runs will refuse, org integrations only", async () => {
    const { rows } = await pg.query<StoredManifest>(STORED_MANIFESTS_QUERY);
    expect(rows.map((r) => `${r.id}@${r.version}`)).toEqual([
      `${BROKEN}@1.0.0`,
      `${BROKEN}@draft`,
      `${CLEAN}@draft`,
      `${DOWNGRADED}@draft`,
      `${UPGRADED}@1.0.0`,
      `${UPGRADED}@2.0.0`,
      `${UPGRADED}@draft`,
    ]);

    const report = manifestIssues(rows);
    expect(report.expressions).toBe(1);
    expect(report.exfiltration).toBe(2);
    // `UPGRADED@1.0.0` is not `latest`, but an agent on `^1.0.0` still runs it: it fails too.
    expect(report.lines.map((l) => l.split(":")[0])).toEqual([
      `${BROKEN}@1.0.0 [exfiltration] auths.k.allow_all_uris`,
      `${BROKEN}@draft [expression] auths.k.delivery.http.value`,
      `${UPGRADED}@1.0.0 [exfiltration] auths.k.allow_all_uris`,
    ]);
  });

  it("lists a {{field}} placeholder in a delivery template", () => {
    const delivery = { env: { A: { value: "{{ key }}" }, B: { value: "{$credential.key}" } } };
    const auth = apiKeyAuth({ authorized_uris: ["https://api.acme.test/**"], delivery });
    const manifest = JSON.stringify({ auths: { k: auth } });
    expect(manifestIssues([{ id: CLEAN, version: "draft", manifest }])).toEqual({
      lines: [
        `${CLEAN}@draft [expression] auths.k.delivery.env.A.value: '{{ key }}' is delivered as literal text; write {$credential.<field>}`,
      ],
      expressions: 1,
      exfiltration: 0,
      advisories: 0,
    });
  });

  it("lists a scope that is not one token and a secret-named field the form shows in clear", () => {
    const auth = {
      type: "oauth2",
      authorized_uris: ["https://api.acme.test/**"],
      required_scopes: ["read write"],
      credentials: {
        schema: {
          properties: {
            api_token: { type: "string" },
            password: { type: "string", format: "password" },
            client_secret: { type: "string", writeOnly: true },
            // Never masked by name: a public key, and a multi-line field.
            host_key: { type: "string" },
            private_key: { type: "string" },
          },
        },
      },
    };
    const manifest = JSON.stringify({ auths: { k: auth } });
    const report = manifestIssues([{ id: CLEAN, version: "draft", manifest }]);
    expect(report.lines.map((l) => l.split(":")[0])).toEqual([
      `${CLEAN}@draft [scope] auths.k.required_scopes.0`,
      `${CLEAN}@draft [clear-secret] auths.k.credentials.schema.properties.api_token`,
    ]);
    expect(report).toMatchObject({ expressions: 0, exfiltration: 0, advisories: 2 });
  });

  it("lists a default_tools entry a remote integration hides or leaves out of its tools_policy", () => {
    const manifest = JSON.stringify({
      ...remoteIntegrationManifest({
        name: CLEAN,
        auths: { k: { type: "oauth2" } },
        tools_policy: { search: {} },
      }),
      hidden_tools: ["send"],
      default_tools: ["search", "serach", "send"],
    });
    expect(manifestIssues([{ id: CLEAN, version: "draft", manifest }])).toEqual({
      lines: [
        `${CLEAN}@draft [default-tools] default_tools: default_tools contains "serach" which is not a tool this integration exposes`,
        `${CLEAN}@draft [default-tools] default_tools: default_tools contains "send" which is not a tool this integration exposes`,
      ],
      expressions: 0,
      exfiltration: 0,
      advisories: 2,
    });
  });

  it("lists a default_tools entry outside the api tools of a none source", () => {
    const manifest = JSON.stringify(
      apiIntegrationManifest({
        name: CLEAN,
        auths: { k: { type: "oauth2", issuer: "https://idp.example.com" } },
        apiCall: { authKey: "k" },
        defaultTools: ["api_call", "nope"],
      }),
    );
    expect(manifestIssues([{ id: CLEAN, version: "1.0.0", manifest }])).toEqual({
      lines: [
        `${CLEAN}@1.0.0 [default-tools] default_tools: default_tools contains "nope" which is not a tool this integration exposes`,
      ],
      expressions: 0,
      exfiltration: 0,
      advisories: 1,
    });
  });
});
