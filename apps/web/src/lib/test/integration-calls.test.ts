// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it } from "bun:test";
import { allocateMcpToolName } from "@appstrate/core/naming";
import { DISPATCHED_FAILURE_CODES } from "@appstrate/core/sidecar-types";
import i18n, { i18nReady } from "../../i18n.ts";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { CALL } from "../../test/integration-call-fixture.ts";
import { actionsOfCall, resultLabel } from "../integration-calls.ts";

await i18nReady;
beforeEach(async () => void (await i18n.changeLanguage("fr")));

/** What the platform's own proxy and MCP doors end a call on, beside the codes a sidecar shares. */
const PLATFORM_CODES = [
  "credential_unusable",
  "encryption_key_unavailable",
  "session_store_unavailable",
  "upstream_response_too_large",
  "bad_gateway",
];

const said = (outcome: string, tool_error: boolean | null = null) => {
  const failed = tool_error === true || !/^([123]\d\d|cancelled)$/.test(outcome);
  return i18n.t(`settings:${resultLabel({ outcome, tool_error, failed })}`, { status: outcome });
};

describe("resultLabel", () => {
  it("has words of its own for every failure code, in both languages", async () => {
    for (const language of ["fr", "en"]) {
      await i18n.changeLanguage(language);
      const words = [...DISPATCHED_FAILURE_CODES, ...PLATFORM_CODES].map((code) => said(code));
      expect(new Set([...words, said("some_new_code")]).size).toBe(words.length + 1);
    }
  });

  it("gives an HTTP failure its status, and tells refused credentials from a refused permission", () => {
    expect(said("401")).toBe("Identifiants refusés (401)");
    expect(said("403")).toBe("Permission refusée (403)");
    expect(said("404")).toBe("Introuvable (404)");
    expect(said("422")).toBe("Requête refusée (422)");
    expect(said("429")).toBe("Trop de requêtes (429)");
    expect(said("503")).toBe("Erreur du service (503)");
    expect(said("999")).toBe("Réponse inattendue (999)");
  });

  it("names the tool's own error, which travels in a 200", () => {
    expect(said("200", true)).toBe("Erreur de l’outil");
    expect(said("200", false)).toBe("Réussi");
  });

  it("tells a stopped call from a success, and an unknown failure without its code", () => {
    expect(said("cancelled")).toBe("Interrompu");
    expect(said("some_new_code")).toBe("Échec");
  });
});

describe("actionsOfCall", () => {
  const action = (id: string, name: string, callId = "call_1"): ToolCallItem => ({
    ...{ kind: "tool", id, entryId: id, responseEntryId: null, callId, name },
    ...{ arguments: {}, lookup: false, state: "success" },
  });
  const of = (call: Partial<typeof CALL>, ...names: string[]) =>
    actionsOfCall(
      { ...CALL, ...call },
      names.map((name, index) => action(String(index), name)),
    ).map(({ name }) => name);

  it("is the one bearing the id, whatever its name", () => {
    expect(of({}, "crm__other")).toEqual(["crm__other"]);
    const items = [action("1", "acme_crm__list_deals", "call_0"), action("2", "x__y")];
    expect(actionsOfCall(CALL, items).map(({ id }) => id)).toEqual(["2"]);
    expect(actionsOfCall({ ...CALL, tool_call_id: null }, items)).toEqual([]);
  });

  it("is told by the integration and the tool, as the run names them", () => {
    expect(of({}, "acme_crm__list_deals", "acme_crm__get_me", "publish_file")).toEqual([
      "acme_crm__list_deals",
    ]);
    expect(of({}, "acme_crm_pro__list_deals", "acme_crm_2__list_deals")).toEqual([
      "acme_crm_2__list_deals",
    ]);
    // A name the model could not be given: rewritten, or cut and hashed.
    expect(of({ tool_name: "deals.list" }, "acme_crm__deals_list", "acme_crm__deals")).toEqual([
      "acme_crm__deals_list",
    ]);
    const long = "list_every_deal_of_the_pipeline_with_its_owner_and_stage";
    const cut = allocateMcpToolName("acme_crm", long, () => false);
    expect(of({ tool_name: long }, cut, "acme_crm__list_every_deal")).toEqual([cut]);
  });

  it("are all those nothing tells apart", () => {
    const twice = ["acme_crm__list_deals", "acme_crm__list_deals"];
    expect(of({}, ...twice, "acme_crm__get_me")).toEqual(twice);
    expect(of({ tool_name: null }, "acme_crm__api_call", "x__y")).toEqual(["acme_crm__api_call"]);
    expect(of({ tool_name: "gone" }, ...twice)).toEqual(twice);
    // `list_deals` and `list.deals` are written alike: only the first one the run held kept that name.
    const plain = "acme_crm__list_deals";
    const renamed = allocateMcpToolName("acme_crm", "list.deals", (name) => name === plain);
    const both = [plain, renamed];
    expect(of({ tool_name: "list.deals" }, ...both, "acme_crm__get_me")).toEqual(both);
  });
});
