// SPDX-License-Identifier: Apache-2.0

/**
 * Which navigations the unsaved-changes guard stops on an agent's sheet, where the definition
 * editor lives under its Définition tab (`#definition`) and a section named in the query:
 * switching tab or section unmounts the editor, opening a modal over it does not.
 */

import { describe, expect, it } from "bun:test";
import { leavesEditor } from "../editor-place.ts";
import {
  agentConfigurationHref,
  SECTION_PARAM,
  sectionHref,
  settingsEditorPlace,
} from "../settings-section-href.ts";

const SHEET = "/o/acme/packages/@acme/worker";
const AGENT = "/o/acme/s/spc_a/agents/@acme/worker";
const origin = "https://app.test";
const url = (path: string) => new URL(path, origin);
const definitionHref = (section: string, extra?: Record<string, string>) =>
  sectionHref(SHEET, "definition", SECTION_PARAM, section, extra);

/** The sheet's resolution, for a reader who may edit the definition. */
const place = (search: URLSearchParams) =>
  settingsEditorPlace(search.get(SECTION_PARAM) ?? "general", search);

const leaves = (from: string, to: string) => leavesEditor(url(from), url(to), place);

describe("leavesEditor on an agent's Définition", () => {
  const definition = definitionHref("schema");

  it("stops a tab switch and a new page", () => {
    expect(leaves(definition, `${SHEET}#versions`)).toBe(true);
    expect(leaves(definition, `${SHEET}?${SECTION_PARAM}=schema`)).toBe(true);
    expect(leaves(definition, "/o/acme/catalogue/agent")).toBe(true);
  });

  // Définition and Fichiers each stage a draft of the manifest; neither stays mounted while the
  // other is open, so leaving one with unsaved edits asks first and two drafts never coexist.
  it("stops a switch between Définition and Fichiers, both ways", () => {
    const files = `${SHEET}?file=manifest.json#files`;
    expect(leaves(definition, files)).toBe(true);
    expect(leavesEditor(url(files), url(definition), () => "")).toBe(true);
  });

  it("lets the definition editor move between its own sections", () => {
    expect(leaves(definition, definitionHref("skills"))).toBe(false);
  });

  it("lets a modal open and close over the editor", () => {
    const withModal = definitionHref("schema", { editManifest: "1" });
    expect(leaves(definition, withModal)).toBe(false);
    expect(leaves(withModal, definition)).toBe(false);
  });

  it("reads a section named by default and by name as one", () => {
    expect(leaves(`${SHEET}#definition`, definitionHref("general"))).toBe(false);
  });
});

describe("agentConfigurationHref", () => {
  it("names the section under the Configuration tab, and nothing from the page left", () => {
    expect(agentConfigurationHref(AGENT, "model")).toBe(`${AGENT}?section=model#configuration`);
    expect(agentConfigurationHref(AGENT, "inputs", { a: "b c" })).toBe(
      `${AGENT}?section=inputs&a=b+c#configuration`,
    );
  });
});
