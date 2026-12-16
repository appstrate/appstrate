// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations of an agent on its card and its row: their logos stacked, the first one named,
 * the rest counted with the names in the label, a required one not active in the space dimmed and
 * said so; on a line with no room for a name, the logos alone.
 */

import { describe, expect, it } from "bun:test";
import type { AgentListIntegration } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { render } from "../../test/render.tsx";
import { IntegrationLogoStack } from "@appstrate/ui/components/integration-logo-stack";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

await i18nReady;
await i18n.changeLanguage("fr");

const integration = (id: string, name: string): AgentListIntegration => ({
  id,
  name,
  icon: null,
  required: true,
  authenticated: true,
});

const tiles = (html: string) => (html.match(/data-testid="integration-logo"/g) ?? []).length;

describe("IntegrationLogoStack", () => {
  it("names the first integration after the logos and counts the others, every name in the label", () => {
    const html = render(
      <IntegrationLogoStack
        integrations={[integration("@a/gmail", "Gmail"), integration("@a/notion", "Notion")]}
      />,
    );
    expect(tiles(html)).toBe(2);
    expect(html).toContain('title="Gmail">Gmail</span>');
    expect(html).toMatch(/>\+1<\/span>/);
    expect(html).toContain('aria-label="Intégrations : Gmail, Notion"');
  });

  it("draws three logos at most beside the name, the count covering every other one", () => {
    const names = ["A", "B", "C", "D", "E", "F"];
    const html = render(
      <IntegrationLogoStack integrations={names.map((name) => integration(`@a/${name}`, name))} />,
    );
    expect(tiles(html)).toBe(3);
    expect(html).toMatch(/>\+5<\/span>/);
    expect(html).toContain("Intégrations : A, B, C, D, E, F");
  });

  it("names one integration alone, with no count", () => {
    const html = render(<IntegrationLogoStack integrations={[integration("@a/gmail", "Gmail")]} />);
    expect(html).toContain(">Gmail</span>");
    expect(html).not.toMatch(/>\+\d+<\/span>/);
  });

  it("on a line with no room for a name, draws three logos and counts the rest, every name in the label", () => {
    const names = ["A", "B", "C", "D", "E", "F"];
    const html = render(
      <IntegrationLogoStack
        integrations={names.map((name) => integration(`@a/${name}`, name))}
        tilesOnly
      />,
    );
    expect(tiles(html)).toBe(3);
    expect(html).toMatch(/>\+3<\/span>/);
    expect(html).not.toContain('title="A"');
    expect(html).toContain("Intégrations : A, B, C, D, E, F");
  });

  it("dims a required integration not active in the space and says so", () => {
    const html = render(
      <IntegrationLogoStack
        integrations={[integration("@a/notion", "Notion"), integration("@a/gmail", "Gmail")]}
        inactive={["@a/notion"]}
      />,
    );
    expect((html.match(/opacity-40 grayscale/g) ?? []).length).toBe(1);
    // The lead's name says it on hover, the count's label for every one.
    expect(html).toContain('title="Notion (non activée dans cet espace)">Notion</span>');
    expect(html).toContain("Notion (non activée dans cet espace), Gmail");
  });

  it("draws nothing for an agent using no integration", () => {
    expect(render(<IntegrationLogoStack integrations={[]} />)).toBe("");
  });
});
