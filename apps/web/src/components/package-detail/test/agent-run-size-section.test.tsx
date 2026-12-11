// SPDX-License-Identifier: Apache-2.0

/**
 * The run-size section says which size runs really get: a hint appears when a stored size is held under
 * the instance ceiling, a note when the backend applies no allocation, and the select is named by
 * the row's label.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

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

const { i18nReady } = await import("../../../i18n.ts");
const { QueryClient } = await import("@tanstack/react-query");
const { $api } = await import("../../../api/client.ts");
const { renderInSpace } = await import("../../../test/space-context.ts");
const { AgentConfigurationTab } = await import("../agent-configuration-tab.tsx");
await i18nReady;

type Size = "s" | "m" | "l";
const SIZES = [
  { size: "s", memory_mb: 1024, cpu: 1 },
  { size: "m", memory_mb: 2048, cpu: 2 },
  { size: "l", memory_mb: 4096, cpu: 4 },
] as const;

function renderSection(state: {
  run_size: Size | null;
  running_size: Size;
  default_size: Size;
  /** Largest size the instance ceiling allows. */
  ceiling?: Size;
  applied?: boolean;
  /** The organization's own choice for the agent. */
  organization?: Size | null;
}): string {
  const { ceiling = "l", applied = true, organization = null, running_size, ...body } = state;
  const rank = (size: Size) => SIZES.findIndex((x) => x.size === size);
  const qc = new QueryClient();
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/run-size", {
      params: {
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        path: { scope: "@acme", name: "reporter" },
      },
    }).queryKey,
    {
      ...body,
      in_force: {
        value: running_size,
        source: body.run_size ? "space" : organization ? "organization" : "default",
      },
      applied,
      // An agent without a sandbox has no size section (`agentSettingsApplies`).
      sandboxed: true,
      organization: { run_size: organization },
      sizes: SIZES.map((s) => ({
        ...s,
        allowed: rank(s.size) <= rank(ceiling),
        held_size: rank(s.size) <= rank(ceiling) ? s.size : ceiling,
      })),
    },
  );
  return renderInSpace(<AgentConfigurationTab packageId="@acme/reporter" section="size" />, {
    overview: false,
    queryClient: qc,
  });
}

const HINT = 'data-testid="agent-run-size-ceiling"';
const NOTE = 'data-testid="agent-run-size-not-applied"';

describe("RunSizeSection ceiling hint", () => {
  it("shows no hint when the stored size is what runs get", () => {
    const html = renderSection({ run_size: "m", running_size: "m", default_size: "m" });
    expect(html).toContain("Taille d");
    expect(html).not.toContain(HINT);
  });

  it("shows the hint when the stored size is held under the ceiling", () => {
    const html = renderSection({
      run_size: "l",
      running_size: "m",
      default_size: "m",
      ceiling: "m",
    });
    expect(html).toContain(HINT);
    expect(html).toContain("les exécutions utilisent la taille M.");
  });

  it("shows no hint when nothing is stored, and the inherit option names the size runs get", () => {
    const html = renderSection({
      run_size: null,
      running_size: "s",
      default_size: "s",
      ceiling: "s",
    });
    expect(html).not.toContain(HINT);
    expect(html).toContain("Hériter de l’organisation (S ");
  });
});

describe("RunSizeSection inheritance", () => {
  it("names the organization's size held under the ceiling, in a space setting its own", () => {
    const html = renderSection({
      run_size: "s",
      running_size: "s",
      default_size: "s",
      ceiling: "m",
      organization: "l",
    });
    expect(html).toContain("Organisation : M ");
    expect(html).not.toContain("Organisation : L ");
  });
});

describe("RunSizeSection not-applied note", () => {
  it("shows the note and no hint when the backend applies no allocation", () => {
    const html = renderSection({
      run_size: "l",
      running_size: "m",
      default_size: "m",
      ceiling: "m",
      applied: false,
    });
    expect(html).toContain(NOTE);
    expect(html).toContain("n’applique aucune limite");
    expect(html).not.toContain(HINT);
  });

  it("shows no note when the backend applies the allocation", () => {
    const html = renderSection({ run_size: "m", running_size: "m", default_size: "m" });
    expect(html).not.toContain(NOTE);
  });
});

describe("RunSizeSection select", () => {
  it("is named by the row's label", () => {
    const html = renderSection({ run_size: null, running_size: "m", default_size: "m" });
    const labelId = html.match(/<div id="([^"]+)" class="text-sm font-medium">Taille d/)?.[1];
    expect(labelId).toBeTruthy();
    expect(html).toContain(`aria-labelledby="${labelId}"`);
  });
});
