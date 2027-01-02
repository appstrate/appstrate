// SPDX-License-Identifier: Apache-2.0

/**
 * E2E seed helpers — create test resources via the real API.
 *
 * Unlike integration test seeds (which insert DB rows directly),
 * these go through the actual HTTP endpoints to test the full stack.
 */

import type { ApiClient } from "./api-client.ts";
import type { APIRequestContext } from "@playwright/test";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import type { SpaceRolePreset } from "@appstrate/core/permissions";
import { createOrgOnlyClient } from "./api-client.ts";
import { E2E_BASE_URL } from "./base-url.ts";

// ─── Auth ───────────────────────────────────────

export interface AuthResult {
  userId: string;
  email: string;
  name: string;
  cookie: string;
}

function uid() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export async function registerUser(
  request: APIRequestContext,
  overrides: { email?: string; name?: string; password?: string } = {},
): Promise<AuthResult> {
  const tag = uid();
  const email = overrides.email ?? `e2e-${tag}@test.com`;
  const name = overrides.name ?? `E2E User ${tag}`;
  const password = overrides.password ?? "TestPassword123!";

  const res = await request.post("/api/auth/sign-up/email", {
    headers: { Origin: E2E_BASE_URL },
    data: { email, password, name },
  });

  if (res.status() !== 200) {
    throw new Error(`Sign-up failed (${res.status()}): ${await res.text()}`);
  }

  const setCookie = res.headers()["set-cookie"] ?? "";
  const match = setCookie.match(/better-auth\.session_token=([^;]+)/);
  if (!match) {
    throw new Error(`No session cookie in sign-up response: ${setCookie}`);
  }

  const body = await res.json();
  return {
    userId: body.user.id,
    email: body.user.email,
    name: body.user.name,
    cookie: `better-auth.session_token=${match[1]}`,
  };
}

// ─── Organizations ──────────────────────────────

export interface OrgResult {
  orgId: string;
  orgName: string;
  orgSlug: string;
  defaultSpaceId: string;
}

export async function createOrg(
  request: APIRequestContext,
  cookie: string,
  overrides: { name?: string; slug?: string } = {},
): Promise<OrgResult> {
  const tag = uid();
  const name = overrides.name ?? `E2E Org ${tag}`;
  const slug = overrides.slug ?? `e2e-org-${tag}`;

  const res = await request.post("/api/orgs", {
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
    },
    data: { name, slug },
  });

  if (res.status() !== 201 && res.status() !== 200) {
    throw new Error(`Create org failed (${res.status()}): ${await res.text()}`);
  }

  const body = await res.json();
  const orgId = body.id;

  // Fetch spaces to find the default one (retry once on connection reset)
  let defaultSpace: { id: string } | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const spacesRes = await request.get("/api/spaces", {
        headers: { Cookie: cookie, "X-Org-Id": orgId },
      });
      const spacesBody = await spacesRes.json();
      defaultSpace = spacesBody.data?.find((a: { isDefault: boolean }) => a.isDefault);
      if (defaultSpace) break;
    } catch {
      if (attempt === 2) throw new Error("Failed to fetch spaces after 3 attempts");
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  if (!defaultSpace) {
    throw new Error("No default space found after org creation");
  }

  return {
    orgId,
    orgName: name,
    orgSlug: slug,
    defaultSpaceId: defaultSpace.id,
  };
}

// ─── Spaces ─────────────────────────────────────

export async function createSpace(
  client: ApiClient | ReturnType<typeof createOrgOnlyClient>,
  name: string,
): Promise<{ id: string; name: string; isDefault: boolean }> {
  const res = await client.post("/spaces", { name });
  if (res.status() !== 201) {
    throw new Error(`Create space failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

/**
 * Invite `user` into `orgId` and have them accept, so the member exists with the
 * space roles the caller names.
 */
export async function joinSpace(
  request: APIRequestContext,
  orgOnlyClient: ReturnType<typeof createOrgOnlyClient>,
  orgId: string,
  user: AuthResult,
  spaceAssignments: Array<{ spaceId: string; preset_role: SpaceRolePreset }>,
): Promise<void> {
  const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: user.email,
    role: "member",
    space_assignments: spaceAssignments,
  });
  if (invited.status() !== 201) throw new Error(`Invite failed: ${await invited.text()}`);
  const { token } = await invited.json();
  const accepted = await request.post(`/invite/${token}/accept`, {
    headers: { Cookie: user.cookie, Origin: E2E_BASE_URL },
  });
  if (accepted.status() !== 200) throw new Error(`Join failed: ${await accepted.text()}`);
}

// ─── Agents (Packages) ──────────────────────────

export async function createAgent(
  client: ApiClient,
  scope: string,
  name: string,
): Promise<{ id: string }> {
  const manifest = {
    schema_version: "0.1",
    name: `${scope}/${name}`,
    display_name: `Test Agent ${name}`,
    version: "0.1.0",
    type: "agent",
    description: `E2E test agent ${name}`,
  };

  const res = await client.post("/packages/agents", {
    manifest,
    content: "You are a test agent.",
  });

  if (res.status() !== 201 && res.status() !== 200) {
    throw new Error(`Create agent failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

// ─── Skills (Packages) ──────────────────────────

/**
 * Create a skill whose draft tree the files editor then authors.
 *
 * `SKILL.md` carries real frontmatter because every route that writes a
 * skill's content runs the same producer check on it: a body without an inline
 * `name:` and a `description:` is refused, so a placeholder here would fail the
 * create rather than the assertion under test.
 */
export async function createSkill(
  client: ApiClient,
  scope: string,
  name: string,
): Promise<{ id: string }> {
  const content = `---\nname: ${name}\ndescription: E2E test skill ${name}.\n---\n\nBody.\n`;
  const manifest = {
    schema_version: "0.1",
    name: `${scope}/${name}`,
    display_name: `Test Skill ${name}`,
    version: "0.1.0",
    type: "skill",
    description: `E2E test skill ${name}`,
  };

  const res = await client.post("/packages/skills", { manifest, content });

  if (res.status() !== 201 && res.status() !== 200) {
    throw new Error(`Create skill failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

/**
 * Create an agent declaring an `input` schema — needed to test per-space
 * isolation of the editor's stored input values. The values a `PUT
 * /agents/{scope}/{name}/input-settings` stores are validated against this
 * schema, so an agent with no input schema cannot store arbitrary values.
 */
export async function createAgentWithInputSchema(
  client: ApiClient,
  scope: string,
  name: string,
  inputProperties: Record<string, unknown>,
  {
    displayName = `Test Agent ${name}`,
    required,
    message,
  }: {
    displayName?: string;
    required?: string[];
    /** It takes a message, so declared. */
    message?: Partial<AgentMessageDeclaration>;
  } = {},
): Promise<{ id: string }> {
  const manifest = {
    schema_version: "0.1",
    name: `${scope}/${name}`,
    display_name: displayName,
    version: "0.1.0",
    type: "agent",
    description: `E2E test agent ${name}`,
    ...(message && { _meta: { "dev.appstrate/interaction": { message } } }),
    input: {
      schema: {
        type: "object",
        properties: inputProperties,
        required,
      },
    },
  };

  const res = await client.post("/packages/agents", {
    manifest,
    content: "You are a test agent.",
  });

  if (res.status() !== 201 && res.status() !== 200) {
    throw new Error(`Create agent failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

// ─── Integrations (Packages) ────────────────────

/**
 * Create an integration whose manifest carries the three fields the index
 * renders: `icon`, `display_name`/`description`, and `keywords`. AFPS makes
 * `source` and `auths` required on an integration, so both are declared —
 * neither is exercised here, the point is a package the index can show.
 *
 * The default source is a local one, which a run carries only on an instance
 * with a sandbox backend; the suite's instance has none. A test that launches
 * or schedules a run carrying the integration passes `serverless: true`
 * (`source.kind: "none"`).
 */
export async function createIntegration(
  client: ApiClient,
  scope: string,
  name: string,
  overrides: {
    keywords?: string[];
    icon?: string;
    description?: string;
    serverless?: boolean;
  } = {},
): Promise<{ id: string }> {
  const manifest = {
    schema_version: "0.1",
    name: `${scope}/${name}`,
    display_name: `Test Integration ${name}`,
    version: "0.1.0",
    type: "integration",
    description: overrides.description ?? `E2E test integration ${name}`,
    keywords: overrides.keywords ?? [],
    icon: overrides.icon ?? "logos:slack-icon",
    source: overrides.serverless
      ? { kind: "none" }
      : {
          kind: "local",
          server: {
            type: "node",
            entry_point: "server/index.ts",
            mcp_config: { command: "bun", args: ["server/index.ts"] },
          },
        },
    auths: {
      api: {
        type: "api_key",
        authorized_uris: ["https://example.invalid/**"],
        credentials: { schema: { type: "object", properties: { api_key: { type: "string" } } } },
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.api_key}",
          },
        },
      },
    },
  };

  const res = await client.post("/packages/integrations", { manifest });

  if (res.status() !== 201 && res.status() !== 200) {
    throw new Error(`Create integration failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

// ─── Webhooks ───────────────────────────────────

export async function createWebhook(
  client: ApiClient,
  overrides: {
    url?: string;
    events?: string[];
    level?: "org" | "space";
    spaceId?: string;
  } = {},
): Promise<{ id: string; url: string; secret: string }> {
  const res = await client.post("/webhooks", {
    level: overrides.level ?? "org",
    url: overrides.url ?? "https://example.com/hook",
    events: overrides.events ?? ["run.success"],
    ...(overrides.spaceId ? { spaceId: overrides.spaceId } : {}),
  });

  if (res.status() !== 201) {
    throw new Error(`Create webhook failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

// ─── End-Users ──────────────────────────────────

export async function createEndUser(
  client: ApiClient,
  overrides: { name?: string; email?: string; externalId?: string } = {},
): Promise<{ id: string; name: string | null; email: string | null }> {
  const res = await client.post("/end-users", {
    name: overrides.name ?? `EU ${Date.now()}`,
    email: overrides.email,
    externalId: overrides.externalId,
  });

  if (res.status() !== 201) {
    throw new Error(`Create end-user failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

// ─── API Keys ───────────────────────────────────

export async function createApiKey(
  client: ApiClient,
  name?: string,
): Promise<{ id: string; key: string; name: string }> {
  const res = await client.post("/api-keys", {
    name: name ?? `E2E Key ${Date.now()}`,
  });

  if (res.status() !== 201) {
    throw new Error(`Create API key failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

// ─── Schedules ──────────────────────────────────

export async function createSchedule(
  client: ApiClient,
  agentScope: string,
  agentName: string,
): Promise<{ id: string }> {
  const res = await client.post(`/agents/${agentScope}/${agentName}/schedules`, {
    cron_expression: "0 * * * *",
    name: `E2E Schedule ${Date.now()}`,
  });

  if (res.status() !== 201) {
    throw new Error(`Create schedule failed (${res.status()}): ${await res.text()}`);
  }
  return res.json();
}

// ─── Space packages (activate / deactivate) ─────────

/**
 * Switch a package ON in a space — the one door, for every package family.
 * `201` when the placement was created, `200` when a placement that already
 * existed was simply switched back on; the act is idempotent either way.
 */
export async function activatePackageInSpace(
  client: ApiClient | ReturnType<typeof createOrgOnlyClient>,
  spaceId: string,
  packageId: string,
): Promise<void> {
  const res = await client.post(`/spaces/${spaceId}/packages`, { packageId });
  if (res.status() !== 201 && res.status() !== 200) {
    throw new Error(`Activate package failed (${res.status()}): ${await res.text()}`);
  }
}

/** Switch it OFF: the placement and its settings stay, the runs stop. */
export async function deactivatePackageInSpace(
  client: ApiClient | ReturnType<typeof createOrgOnlyClient>,
  spaceId: string,
  scope: string,
  name: string,
): Promise<void> {
  const res = await client.delete(`/spaces/${spaceId}/packages/${scope}/${name}`);
  if (res.status() !== 204 && res.status() !== 200) {
    throw new Error(`Deactivate package failed (${res.status()}): ${await res.text()}`);
  }
}
