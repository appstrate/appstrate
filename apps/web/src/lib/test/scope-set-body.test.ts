// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ScopeChoice } from "../../components/integration-detail/connect-scope-choice";
import { scopeSetCreateBody, scopeSetUpdateBody } from "../scope-set-body";

const CHOICE = {
  baseline: ["openid"],
  selectable: [
    { value: "gmail.compose", label: "Rédiger" },
    { value: "gmail.send", label: "Envoyer" },
  ],
} as ScopeChoice;

describe("scope set request bodies", () => {
  it("POST: trims the name, keeps the ticked selectable scopes in catalog order, leaves out an empty description", () => {
    expect(
      scopeSetCreateBody(CHOICE, {
        name: "  Envoi  ",
        description: "   ",
        ticked: ["gmail.send", "openid", "gmail.compose", "gmail.gone"],
      }),
    ).toEqual({ name: "Envoi", scopes: ["gmail.compose", "gmail.send"] });
  });

  it("POST: sends the trimmed description when there is one", () => {
    expect(
      scopeSetCreateBody(CHOICE, {
        name: "Envoi",
        description: " Pour les relances ",
        ticked: ["gmail.send"],
      }),
    ).toEqual({ name: "Envoi", description: "Pour les relances", scopes: ["gmail.send"] });
  });

  it("PATCH: sends the whole editor, an emptied description as null", () => {
    expect(
      scopeSetUpdateBody(CHOICE, { name: "Envoi", description: "", ticked: ["gmail.send"] }),
    ).toEqual({ name: "Envoi", description: null, scopes: ["gmail.send"] });
    expect(
      scopeSetUpdateBody(CHOICE, { name: "Envoi", description: "Note", ticked: ["gmail.send"] }),
    ).toEqual({ name: "Envoi", description: "Note", scopes: ["gmail.send"] });
  });
});
