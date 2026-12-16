// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { popupLanguage, popupText } from "../../../src/lib/popup-i18n.ts";

describe("popupLanguage", () => {
  it("is French when the reader asks for nothing or for a language the pages lack", () => {
    expect(popupLanguage(undefined)).toBe("fr");
    expect(popupLanguage("")).toBe("fr");
    expect(popupLanguage("de-DE,es;q=0.8")).toBe("fr");
  });

  it("follows the highest-ranked language written, by q then by order", () => {
    expect(popupLanguage("en-US,fr;q=0.5")).toBe("en");
    expect(popupLanguage("fr;q=0.4, en;q=0.9")).toBe("en");
    expect(popupLanguage("de, en;q=0.5")).toBe("en");
    expect(popupLanguage("en;q=0, fr")).toBe("fr");
    expect(popupLanguage("*, en;q=0.1")).toBe("en");
  });
});

describe("popupText", () => {
  it("fills placeholders and reads the dashboard's own refusal sentence", () => {
    expect(popupText("en", "connectPopup.oauthError", { code: "access_denied" })).toBe(
      "OAuth error: access_denied",
    );
    expect(popupText("fr", "apiError.authorization_server_unreachable")).toContain("ne répond pas");
  });
});
