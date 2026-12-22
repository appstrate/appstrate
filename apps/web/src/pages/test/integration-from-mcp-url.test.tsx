// SPDX-License-Identifier: Apache-2.0

/**
 * The wizard once its package exists: the publish reads the server once, and the step that follows
 * is read from the package, never held by the page alone.
 */

import { describe, expect, it, spyOn } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { installThemeEnv } from "../../test/theme-env.ts";
import type { ToolPolicy } from "../../lib/integration-tool-policy.ts";

installThemeEnv({ location: { origin: "https://app.example.test" } });

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { $api, client } = await import("../../api/client.ts");
const { packageDetailQueryOptions } = await import("../../hooks/use-packages.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { elementsByTestId } = await import("../../test/testid-walker.tsx");
const { IntegrationFromMcpUrlPage } = await import("../integration-from-mcp-url.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
const t = (key: string, options = {}) => i18n.t(key, { ns: "agents", ...options });

const ID = "@acme/notes";
const ORG = { "X-Org-Id": "org_1" };
const POLICY_PATH = "/api/org-integrations/{scope}/{name}/tool-policy";
const manifest = {
  name: ID,
  version: "1.0.0",
  display_name: "Notes",
  source: {
    kind: "remote",
    remote: { url: "https://mcp.acme.test/mcp", transport: "streamable-http" },
  },
};
const pending: ToolPolicy = {
  tool_admission: "review",
  listed: [{ name: "search", fingerprint: "fp", definition: { name: "search" } }],
  approvals: [],
  blocks: [],
  tools: [
    {
      name: "search",
      status: "pending",
      organization_status: "pending",
      unblocked_status: "pending",
      admitted_by_auto: true,
      origin: "listed",
      modified: false,
      approval: null,
      block: null,
    },
  ],
};
const allowed: ToolPolicy = {
  ...pending,
  tools: [{ ...pending.tools[0]!, status: "available", organization_status: "available" }],
};

interface Facts {
  published: boolean;
  homeWritable?: boolean;
  permissions?: string[];
  policy?: ToolPolicy;
  open?: boolean;
  transport?: string;
  connection?: string;
}

function seeded({
  published,
  homeWritable = true,
  permissions = [],
  policy,
  open = false,
  transport = "streamable-http",
  connection = published ? "not_required" : "not_published",
}: Facts): QueryClient {
  const qc = memberSpaceClient([
    testSpace("spc_a", ["integrations:read", "agents:write", ...permissions]),
  ]);
  qc.setDefaultOptions({ queries: { staleTime: Infinity } });
  const served = {
    ...manifest,
    source: { kind: "remote", remote: { ...manifest.source.remote, transport } },
  };
  qc.setQueryData(
    packageDetailQueryOptions("integration", { orgId: "org_1", spaceId: "spc_a" }, ID).queryKey,
    {
      id: ID,
      manifest: served,
      home_writable: homeWritable,
      version_count: published ? 1 : 0,
      etag: '"1"',
    },
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/integrations/{packageId}", {
      params: { path: { packageId: ID }, header: { ...ORG, "X-Space-Id": "spc_a" } },
    }).queryKey,
    {
      manifest: served,
      display_name: "Notes",
      active: true,
      auths: [],
      allow_undeclared_tools: open,
      proxy_connection: { status: connection, imposed: false },
      tool_snapshot: published ? { connection_id: null, listed_at: "2026-12-21T10:00:00Z" } : null,
    },
  );
  if (policy) {
    qc.setQueryData(
      $api.queryOptions("get", POLICY_PATH, {
        params: { path: { scope: "@acme", name: "notes" }, header: ORG },
      }).queryKey,
      policy,
    );
  }
  return qc;
}

const page = (facts: Facts, node = <IntegrationFromMcpUrlPage />) =>
  renderInSpace(node, {
    spanning: false,
    queryClient: seeded(facts),
    rest: "integrations/new/mcp",
    search: `?package=${encodeURIComponent(ID)}`,
  });
const ready = t("integrationWizard.ready.title");
const title = t("integrationWizard.tools.title");

describe("the wizard of a published integration", () => {
  it("comes back to the tools while some wait, with one way to leave them for later", () => {
    const html = page({ published: true, policy: pending });
    expect(html).toContain(title);
    expect(html).toContain('data-testid="tool-batch-tick-search"');
    expect(html).not.toContain(ready);
    expect(html).toContain(t("integrationWizard.tools.later"));
    expect(html).not.toContain(t("integrationWizard.resume.later"));
  });

  it("is ready once they are decided, saying what is allowed", () => {
    const html = page({ published: true, policy: allowed });
    expect(html).toContain(ready);
    expect(html).toContain("1 outil disponible");
  });

  it("shows neither while the policy loads", () => {
    const html = page({ published: true });
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain(ready);
    expect(html).not.toContain(title);
  });

  it("asks a holder of `org-integrations:configure`, and nobody who does not decide", () => {
    const facts = { published: true, homeWritable: false, policy: pending };
    expect(page({ ...facts, permissions: ["org-integrations:configure"] })).toContain(title);
    const reader = page(facts);
    expect(reader).toContain(ready);
    expect(reader).toContain(t("integrationWizard.ready.tools.unknown"));
  });

  it("asks for the tools before a connection the reader does not have", () => {
    const html = page({ published: true, policy: pending, connection: "none" });
    expect(html).toContain(title);
    expect(page({ published: true, policy: allowed, connection: "none" })).not.toContain(ready);
  });

  it("asks nothing for an open catalog, nor for a server that cannot be listed", () => {
    expect(page({ published: true, policy: pending, open: true })).toContain(ready);
    expect(page({ published: true, policy: pending, transport: "sse" })).toContain(ready);
  });
});

describe("the wizard's publication", () => {
  /** Clicks « Publier » once and answers the POSTs sent, in order. */
  async function publish(transport?: string, refuse = false): Promise<string[]> {
    const posts: string[] = [];
    const spies = [
      spyOn(client, "PATCH").mockResolvedValue({
        data: { id: ID },
        response: new Response(),
      }),
      spyOn(client, "GET").mockResolvedValue({ data: undefined }),
      spyOn(client, "POST").mockImplementation((async (url: string) => {
        posts.push(url);
        if (refuse && url.endsWith("/versions")) throw new Error("refused");
        return { data: { id: 1, version: "1.0.0" }, response: new Response() };
      }) as never),
    ];
    try {
      let click: (() => void) | undefined;
      function Probe() {
        click = elementsByTestId(<IntegrationFromMcpUrlPage />).get("integration-wizard-publish")
          ?.onClick as () => void;
        return null;
      }
      page({ published: false, transport }, <Probe />);
      click!();
      for (let turn = 0; turn < 100 && !posts.some((url) => url.endsWith("/versions")); turn++)
        await Bun.sleep(1);
      await Bun.sleep(10);
      return posts;
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }
  const VERSIONS = "/api/packages/integrations/{scope}/{name}/versions";
  const READ = "/api/integrations/{packageId}/tool-snapshot/refresh";

  it("reads the server's tools once, after the version is published", async () => {
    expect(await publish()).toEqual([VERSIONS, READ]);
  });

  it("reads nothing when nothing was published, nor from a server that cannot be listed", async () => {
    expect(await publish(undefined, true)).toEqual([VERSIONS]);
    expect(await publish("sse")).toEqual([VERSIONS]);
  });
});
