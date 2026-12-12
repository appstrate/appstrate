// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's Configuration: exactly the space-level sections, each opening a panel of its own. The
 * definition, files and versions are its sheet's.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { AgentDetail } from "@appstrate/shared-types";
import type { components } from "../../../api/client.ts";
import type { Versioned } from "../../../hooks/use-packages.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

// Same environment as `settings-editing.test.tsx`.
installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { renderInSpace, testSpace } = await import("../../../test/space-context.ts");
const { AgentConfigurationRail } = await import("../agent-configuration-rail.tsx");
const { orgKeys } = await import("../../../lib/query-keys.ts");
const agentsFr = (await import("../../../locales/fr/agents.json")).default;
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const ORG: components["schemas"]["Organization"] = {
  id: "org_a",
  name: "Acme",
  slug: "acme",
  icon: null,
  color: null,
  role: "owner",
  permissions: ["agents:read", "agents:configure", "schedules:read", "integrations:read"],
  createdAt: "2026-01-01T00:00:00Z",
  deleting_at: null,
};

const DETAIL: Versioned<AgentDetail> = {
  id: "@acme/worker",
  icon: null,
  color: null,
  source: "local",
  dependencies: { skills: [], integrations: [] },
  input: {
    schema: { type: "object", properties: {} },
    values: {},
    locked_fields: [],
    organization: { values: {} },
    in_force: { values: {}, sources: {} },
  },
  running_runs: 0,
  last_run: null,
  prompt: "Do the thing.",
  manifest: { name: "@acme/worker" },
  scope: "@acme",
  version: "1.0.0",
  definition: "draft",
  home_space_id: "spc_home",
  home_writable: true,
  home_deletable: false,
  home_shareable: false,
  effective_timeout_seconds: 300,
  active: true,
  space_ids: ["spc_home"],
  read_space_ids: ["spc_home"],
  etag: null,
};

/** An agent declaring an integration and an input, so every section has something to configure. */
const DECLARING: Versioned<AgentDetail> = {
  ...DETAIL,
  dependencies: {
    skills: [],
    integrations: [{ id: "@acme/gmail" } as AgentDetail["dependencies"]["integrations"][number]],
  },
  input: { ...DETAIL.input, schema: { type: "object", properties: { city: { type: "string" } } } },
};

/** The page of `detail` with `section` asked for, to a reader every section opens to. */
function renderSection(section: string, detail: Versioned<AgentDetail> = DECLARING): string {
  const queryClient = new QueryClient();
  queryClient.setQueryData(orgKeys.all, [ORG]);
  // The page sits in a space, whose role decides what opens.
  queryClient.setQueryData(["get", "/api/spaces", { params: { header: { "X-Org-Id": ORG.id } } }], {
    object: "list",
    hasMore: false,
    data: [testSpace("spc_a", ORG.permissions)],
  });
  return renderInSpace(<AgentConfigurationRail packageId={detail.id} detail={detail} />, {
    queryClient,
    overview: false,
    orgId: ORG.id,
    rest: "agents/@acme/worker",
    search: `?section=${section}#configuration`,
  });
}

/** The section ids `html` links to, in order. */
const railIds = (html: string) =>
  [...html.matchAll(/href="[^"]*section=([a-z-]+)[^"]*"/g)].map((match) => match[1]!);

/** What the page shows beside the rail, past the phone menu. */
function panel(html: string): string {
  const content = html.slice(html.indexOf("</aside>"));
  return content.slice(content.indexOf("</button></div>"));
}

describe("agent Configuration", () => {
  const page = renderSection("model");
  const rail = page.slice(0, page.indexOf("</aside>"));

  it("opens a panel of its own for every rail entry", () => {
    // A text only its own panel shows, per section.
    const ownText: Record<string, keyof typeof agentsFr> = {
      model: "detail.configuration.modelIntro",
      proxy: "detail.configuration.proxyIntro",
      size: "detail.configuration.runSizeIntro",
      inputs: "detail.configuration.inputsDescription",
      connections: "detail.configuration.connectionsDescription",
      schedules: "detail.configuration.schedulesDescription",
    };
    const ids = railIds(rail);
    expect(ids).toEqual(Object.keys(ownText));
    const panels = new Map(ids.map((id) => [id, panel(renderSection(id))]));
    for (const [id, html] of panels) {
      for (const [other, key] of Object.entries(ownText)) {
        expect({ id, key, shown: html.includes(agentsFr[key]) }).toEqual({
          id,
          key,
          shown: other === id,
        });
      }
    }
  });

  it("hides Connexions and Entrées par défaut for an agent declaring neither", () => {
    const hidden = renderSection("model", DETAIL);
    expect(railIds(hidden.slice(0, hidden.indexOf("</aside>")))).toEqual([
      "model",
      "proxy",
      "size",
      "schedules",
    ]);
  });

  it("opens the first section for a hidden one named in the address", () => {
    for (const id of ["connections", "inputs"]) {
      const html = panel(renderSection(id, DETAIL));
      expect(html.includes(agentsFr["detail.configuration.modelIntro"])).toBe(true);
      expect(html.includes(agentsFr["detail.configuration.connectionsDescription"])).toBe(false);
    }
  });
});
