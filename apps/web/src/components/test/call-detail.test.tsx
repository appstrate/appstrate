// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import type { IntegrationCall } from "../../hooks/use-integration-usage.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { CALL } from "../../test/integration-call-fixture.ts";

installSpaStorage();

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { CallDetail } = await import("../call-detail.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat"]);

const FAILED: ToolCallItem = {
  kind: "tool",
  id: "tool:call_1",
  entryId: "12",
  responseEntryId: "13",
  callId: "call_1",
  name: "crm__upload",
  arguments: { file: "devis.pdf" },
  lookup: false,
  response: {
    type: "tool_call_response",
    id: "call_1",
    response: "quota dépassé",
    is_error: true,
  },
  state: "error",
};

const draw = (calls: IntegrationCall[], item?: ToolCallItem, spanning = false, more = false) =>
  renderInSpace(<CallDetail calls={calls} more={more} action={item && { state: "read", item }} />, {
    spanning,
    queryClient: memberSpaceClient([testSpace("spc_a", [])]),
  });

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("CallDetail", () => {
  it("puts the several calls of an action under it, a line each", () => {
    const parts = [
      CALL,
      { ...CALL, id: 6, outcome: "503", failed: true },
      { ...CALL, id: 5, outcome: "cancelled" },
    ];
    const html = draw(parts, FAILED);
    expect(count(html, "<li ")).toBe(3);
    expect(html).not.toContain("<dl");
    const at = ["devis.pdf", "3 appels envoyés", "Réussi", "Erreur du service (503)", "Interrompu"];
    const order = at.map((text) => html.indexOf(text));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(count(html, ">Entrée<")).toBe(1);
    expect(draw(parts, FAILED, false, true)).toContain("Les 3 derniers appels envoyés");
  });

  it("draws one call without a list, and an action without a call as itself", () => {
    expect(draw([CALL])).not.toContain("<ol");
    const alone = draw([], FAILED);
    expect(alone).toContain("devis.pdf");
    expect(alone).not.toContain("<dl");
    expect(alone).not.toContain("<ol");
  });

  it("names who the call ran as, a dash where the name is withheld", () => {
    const actorOf = (html: string) => html.match(/Exécuté par<\/dt><dd[^>]*>(.*?)<\/dd>/)?.[1];
    expect(actorOf(draw([{ ...CALL, actor_name: "Marie" }]))).toContain(">Marie<");
    expect(actorOf(draw([CALL]))).toBe("—");
  });

  it("names the space where the page spans several", () => {
    expect(draw([CALL])).not.toContain("Atelier");
    expect(draw([CALL], undefined, true)).toContain("Atelier");
  });
});
