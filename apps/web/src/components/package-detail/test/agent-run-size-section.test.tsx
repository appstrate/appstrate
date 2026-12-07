// SPDX-License-Identifier: Apache-2.0

/**
 * The run-size section says which size runs really get: a hint appears whenever the instance ceiling
 * clamps what the agent asks for (its stored size, or the default when none is stored), and the
 * select is named by the row's label.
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
  effective_size: Size;
  default_size: Size;
  max_run_size: Size;
}): string {
  const qc = new QueryClient();
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/run-size", {
      params: {
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        path: { scope: "@acme", name: "reporter" },
      },
    }).queryKey,
    {
      ...state,
      sizes: SIZES.map((s) => ({
        ...s,
        allowed:
          SIZES.findIndex((x) => x.size === s.size) <=
          SIZES.findIndex((x) => x.size === state.max_run_size),
      })),
    },
  );
  return renderInSpace(<AgentConfigurationTab packageId="@acme/reporter" section="size" />, {
    overview: false,
    queryClient: qc,
  });
}

const HINT = 'data-testid="agent-run-size-ceiling"';

describe("RunSizeSection ceiling hint", () => {
  it("shows no hint when the stored size is what runs get", () => {
    const html = renderSection({
      run_size: "m",
      effective_size: "m",
      default_size: "m",
      max_run_size: "l",
    });
    expect(html).toContain("Taille d");
    expect(html).not.toContain(HINT);
  });

  it("shows the hint when the stored size is clamped by the ceiling", () => {
    const html = renderSection({
      run_size: "l",
      effective_size: "m",
      default_size: "m",
      max_run_size: "m",
    });
    expect(html).toContain(HINT);
    expect(html).toContain("les exécutions utilisent la taille M.");
  });

  it("shows the hint when nothing is stored and the ceiling is below the default", () => {
    const html = renderSection({
      run_size: null,
      effective_size: "s",
      default_size: "m",
      max_run_size: "s",
    });
    expect(html).toContain(HINT);
    expect(html).toContain("les exécutions utilisent la taille S.");
  });

  it("shows no hint when nothing is stored and the default fits", () => {
    const html = renderSection({
      run_size: null,
      effective_size: "m",
      default_size: "m",
      max_run_size: "l",
    });
    expect(html).not.toContain(HINT);
  });
});

describe("RunSizeSection select", () => {
  it("is named by the row's label", () => {
    const html = renderSection({
      run_size: null,
      effective_size: "m",
      default_size: "m",
      max_run_size: "l",
    });
    const labelId = html.match(/<div id="([^"]+)" class="text-sm font-medium">Taille d/)?.[1];
    expect(labelId).toBeTruthy();
    expect(html).toContain(`aria-labelledby="${labelId}"`);
  });
});
