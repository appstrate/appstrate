// SPDX-License-Identifier: Apache-2.0

/** The delivery block of an auth: where the credential goes, and the fields that follow it. */

import { beforeAll, describe, expect, it } from "bun:test";
import { act } from "react";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "https://app.test" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { OptionSelect } = await import("../../app-ui/option-select.tsx");
const { inAcme } = await import("../../../test/mount-node.tsx");
const { render } = await import("../../../test/render.tsx");
const { AuthsSection } = await import("../auths-section.tsx");

await i18nReady;
beforeAll(async () => {
  await i18n.changeLanguage("fr");
  await i18n.loadNamespaces(["common", "agents", "settings"]);
});

const manifestOf = (type: string, http: Record<string, unknown>) => ({
  auths: {
    primary: {
      type,
      authorized_uris: ["https://x.test/**"],
      credentials: {
        schema: {
          type: "object",
          required: ["api_key"],
          properties: { api_key: { type: "string" } },
        },
      },
      delivery: { http: { value: "{$credential.api_key}", ...http } },
    },
  },
});
const header = { in: "header", name: "X-Api-Key" };
const query = { in: "query", name: "key" };

const draw = (type: string, http: Record<string, unknown>) =>
  render(<AuthsSection manifest={manifestOf(type, http)} onChange={() => {}} />);

describe("AuthsSection, delivery", () => {
  for (const type of ["api_key", "custom"]) {
    it(`offers the placement on ${type}`, () => {
      expect(draw(type, header)).toContain("auth-delivery-placement-0");
    });
  }

  for (const type of ["oauth2", "basic", "mtls"]) {
    it(`offers no placement on ${type}`, () => {
      expect(draw(type, header)).not.toContain("auth-delivery-placement-0");
    });
  }

  it("names the header and hints at its scheme prefix", () => {
    const html = draw("api_key", header);
    expect(html).toContain("Nom de l'en-tête");
    expect(html).toContain('placeholder="Bearer "');
    expect(html).not.toContain("Nom du paramètre");
  });

  it("names the parameter, without a scheme prefix, and says a header is preferred", () => {
    const html = draw("api_key", query);
    expect(html).toContain("Nom du paramètre");
    expect(html).not.toContain('placeholder="Bearer "');
    expect(html).not.toContain("Nom de l'en-tête");
    expect(html).toContain("Préférez l'en-tête");
  });

  it("ties the absence of injection to an empty name, not to an empty value", () => {
    const html = draw("api_key", query);
    const skip = html.indexOf("Vide pour ne pas injecter");
    expect(skip).toBeGreaterThan(html.indexOf("auth-delivery-name-0"));
    expect(skip).toBeLessThan(html.indexOf("auth-delivery-prefix-0"));
    expect(html.lastIndexOf("Vide pour ne pas injecter")).toBe(skip);
  });

  it("hints at the type's own value, and warns of one the connection does not hold", () => {
    const warning = "La valeur utilise api_key, que la connexion n'enregistre pas";
    const apiKey = draw("api_key", header);
    expect(apiKey).toContain("Gabarit, ex. {$credential.api_key}.");
    expect(apiKey).not.toContain("auth-delivery-unstored-0");
    const oauth2 = draw("oauth2", header);
    expect(oauth2).toContain("Gabarit, ex. {$credential.access_token}.");
    expect(oauth2).toContain(warning);
    // With no name, nothing is injected: no value to warn of.
    expect(draw("oauth2", { ...header, name: "" })).not.toContain("auth-delivery-unstored-0");
  });

  it("shows a placement the type refuses, so that it can be changed", () => {
    expect(draw("oauth2", query)).toContain("auth-delivery-placement-0");
  });
});

describe("AuthsSection, edits", () => {
  const { mount } = inAcme(container);

  it("writes the placement picked, and returns to the header with a type that allows no other", async () => {
    let written: Record<string, unknown> = {};
    const drawn = await mount(
      <AuthsSection
        manifest={manifestOf("api_key", header)}
        onChange={(next) => (written = next)}
      />,
      [],
    );
    const pick = (option: string, value: string) =>
      act(async () =>
        drawn
          .propsOf(OptionSelect)
          .find(({ options }) => options.some((o) => o.value === option))!
          .onValueChange(value),
      );

    await pick("query", "query");
    expect(written).toMatchObject({
      auths: { primary: { type: "api_key", delivery: { http: { in: "query" } } } },
    });
    await pick("oauth2", "basic");
    expect(written).toMatchObject({
      auths: {
        primary: {
          type: "basic",
          credentials: { schema: { required: ["username", "password"] } },
          delivery: {
            http: { in: "header", value: "{$credential.username}:{$credential.password}" },
          },
        },
      },
    });
    expect(
      drawn.propsOf(OptionSelect).some(({ options }) => options.some((o) => o.value === "query")),
    ).toBe(false);
  });
});
