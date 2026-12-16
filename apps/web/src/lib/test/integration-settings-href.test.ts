// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Configuration (its Studio `#configuration` tab): the address of each section;
 * and on its sheet, which navigations leave the definition editor its Définition sections share.
 */

import { describe, expect, it } from "bun:test";
import { leavesEditor } from "../editor-place.ts";
import {
  INTEGRATION_DEFINITION_SECTIONS,
  integrationConfigurationHref,
  SECTION_PARAM,
  sectionHref,
  settingsEditorPlace,
} from "../settings-section-href.ts";

const INTEGRATION = "/o/acme/s/spc_a/integrations/@acme/gmail";
const SHEET = "/o/acme/packages/@acme/gmail";
const url = (path: string) => new URL(path, "https://app.test");
const definitionHref = (section: string, extra?: Record<string, string>) =>
  sectionHref(SHEET, "definition", SECTION_PARAM, section, extra);

const place = (search: URLSearchParams) =>
  settingsEditorPlace(
    search.get(SECTION_PARAM) ?? "identity",
    search,
    INTEGRATION_DEFINITION_SECTIONS,
  );
const leaves = (from: string, to: string) => leavesEditor(url(from), url(to), place);

describe("integrationConfigurationHref", () => {
  it("names the section under the Configuration tab, and nothing from the page left", () => {
    expect(integrationConfigurationHref(INTEGRATION, "access")).toBe(
      `${INTEGRATION}?section=access#configuration`,
    );
    expect(integrationConfigurationHref(INTEGRATION, "tools")).toBe(
      `${INTEGRATION}?section=tools#configuration`,
    );
  });
});

describe("leavesEditor on an integration's Définition", () => {
  const identity = definitionHref("identity");

  it("lets the definition editor move between its own sections", () => {
    expect(leaves(identity, definitionHref("auth-methods"))).toBe(false);
    expect(leaves(identity, definitionHref("source"))).toBe(false);
  });

  it("stops a switch to a section another view renders", () => {
    expect(leaves(identity, definitionHref("functioning"))).toBe(true);
    expect(leaves(identity, `${SHEET}#files`)).toBe(true);
    expect(leaves(identity, `${SHEET}#tools`)).toBe(true);
  });

  it("lets the raw manifest open over Identité", () => {
    expect(leaves(identity, definitionHref("identity", { editManifest: "1" }))).toBe(false);
  });
});
