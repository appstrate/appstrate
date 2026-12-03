// SPDX-License-Identifier: Apache-2.0

/**
 * A package page's skeleton draws the space line its open section starts with: a section set in a
 * space, in the mode. A section set at two levels is the organization's in the mode and names no
 * space. The default section is the page's own (`resolveAgentSettingsSection`,
 * `resolveIntegrationSettingsSection`), not a guess.
 */

import { describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { PackageDetailSkeleton } = await import("../loading-skeletons.tsx");

await i18nReady;

/** `SpaceLineBlocks`' row: the space line. */
const SPACE_LINE = "mb-6 flex min-h-8 items-center gap-2";

function skeleton(
  type: "agent" | "integration",
  grants: string[],
  entry: string,
  { overview = true, spaces = 2 }: { overview?: boolean; spaces?: number } = {},
) {
  const queryClient = memberSpaceClient(
    ["spc_a", "spc_b"].slice(0, spaces).map((id) => testSpace(id, grants)),
  );
  return renderInSpace(<PackageDetailSkeleton type={type} />, {
    overview,
    queryClient,
    initialEntries: [entry],
  });
}

describe("an agent's settings skeleton in « Tous les espaces »", () => {
  it("draws none for the model, proxy and inputs: the organization's in the mode, the space's out of it", () => {
    for (const section of ["model", "proxy", "inputs"]) {
      for (const overview of [true, false]) {
        const html = skeleton(
          "agent",
          ["agents:read", "agents:configure"],
          `/agents/@a/b?agentSettings=${section}#settings`,
          { overview },
        );
        expect(html).not.toContain(SPACE_LINE);
      }
    }
  });

  it("draws the line of a space-only setting named in the address, once a space grants it", () => {
    const html = skeleton(
      "agent",
      ["agents:read", "integrations:read"],
      "/agents/@a/b?agentSettings=connections#settings",
    );
    expect(html).toContain(SPACE_LINE);
  });
});

describe("an integration's settings skeleton in « Tous les espaces »", () => {
  it("draws the line of the Authentification opened for a reader who configures it", () => {
    const html = skeleton(
      "integration",
      ["integrations:read", "integrations:configure"],
      "/integrations/@a/b#settings",
    );
    expect(html).toContain(SPACE_LINE);
  });

  it("draws none for a reader who configures it nowhere: the page opens the files", () => {
    expect(
      skeleton("integration", ["integrations:read"], "/integrations/@a/b#settings"),
    ).not.toContain(SPACE_LINE);
  });

  it("draws none for the access rules, which open with the organization's rule in the mode", () => {
    for (const overview of [true, false]) {
      expect(
        skeleton(
          "integration",
          ["integrations:read", "integrations:configure"],
          "/integrations/@a/b?integrationSettings=access#settings",
          { overview },
        ),
      ).not.toContain(SPACE_LINE);
    }
  });

  it("CONTROL: draws no line for Authentification out of the mode", () => {
    expect(
      skeleton(
        "integration",
        ["integrations:read", "integrations:configure"],
        "/integrations/@a/b#settings",
        { overview: false },
      ),
    ).not.toContain(SPACE_LINE);
  });
});
