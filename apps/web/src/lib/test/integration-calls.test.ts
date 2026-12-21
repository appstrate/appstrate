// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { resultLabel } from "../integration-calls.ts";

await i18nReady;
beforeEach(async () => void (await i18n.changeLanguage("fr")));

const said = (outcome: string, tool_error: boolean | null = null) => {
  const failed = tool_error === true || !/^[123]\d\d$/.test(outcome);
  const key = resultLabel({ outcome, tool_error, failed });
  return key && i18n.t(`settings:${key}`, { status: outcome });
};

describe("resultLabel", () => {
  it("words every family of outcome in both languages", async () => {
    const words = {
      "200": ["Réussi", "Succeeded"],
      "302": ["Réussi", "Succeeded"],
      "401": ["Accès refusé (401)", "Access denied (401)"],
      "403": ["Accès refusé (403)", "Access denied (403)"],
      "404": ["Introuvable (404)", "Not found (404)"],
      "422": ["Requête refusée (422)", "Request refused (422)"],
      "429": ["Trop de requêtes (429)", "Too many requests (429)"],
      "503": ["Erreur du service (503)", "Service error (503)"],
      "999": ["Réponse inattendue (999)", "Unexpected answer (999)"],
      unauthorized_target: ["Adresse non autorisée", "Address not allowed"],
      blocked_target: ["Adresse bloquée", "Address blocked"],
      credential_unusable: ["Connexion inutilisable", "Connection unusable"],
      encryption_key_unavailable: ["Connexion indéchiffrable", "Connection cannot be decrypted"],
      session_store_unavailable: ["Session non enregistrée", "Session not saved"],
      upstream_unresolvable: ["Adresse introuvable", "Address not found"],
      upstream_unreachable: ["Service injoignable", "Service unreachable"],
      upstream_timeout: ["Délai dépassé", "Timed out"],
      upstream_response_too_large: ["Réponse trop volumineuse", "Answer too large"],
      bad_gateway: ["Réponse illisible", "Unreadable answer"],
    };
    for (const [column, language] of ["fr", "en"].entries()) {
      await i18n.changeLanguage(language);
      for (const [outcome, expected] of Object.entries(words))
        expect([outcome, said(outcome)]).toEqual([outcome, expected[column]!]);
    }
  });

  it("names the tool's own error, which travels in a 200", () => {
    expect(said("200", true)).toBe("Erreur de l’outil");
    expect(said("200", false)).toBe("Réussi");
  });

  it("has no words for a code it does not know", () => {
    expect(said("some_new_code")).toBeNull();
  });
});
