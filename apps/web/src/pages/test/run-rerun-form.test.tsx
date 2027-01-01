// SPDX-License-Identifier: Apache-2.0

/** « Relancer » on a run's page: a form that opens on what the run was given, and sends what changed. */

import { describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { toast } from "sonner";
import type { AgentDetail, EnrichedRun } from "@appstrate/shared-types";
import { installComposerDocument } from "../../../../../packages/ui/test/composer-document.ts";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
const composer = installComposerDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { queryClient: appClient } = await import("../../lib/query-client.ts");
const { dialogForm } = await import("../../test/dialog-form.tsx");
const { inAcme, nameOf } = await import("../../test/mount-node.tsx");
const { drafts } = await import("../../stores/composer-drafts.ts");
const { message, runPage } = await import("../../test/run-page.tsx");
const { fileFixture } = await import("../../test/render.tsx");
const { continuing } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
// Loaded here: the first test that draws a form would wait for it.
await import("@appstrate/ui/schema-form");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount } = inAcme(container);
const { view } = runPage(container);

const MAY = ["runs:read", "agents:read", "agents:run", "files:read"];
const PDF = { type: "string", format: "uri", contentMediaType: "application/pdf" } as const;
const PARAMETERS: AgentDetail["input"]["schema"] = {
  type: "object",
  properties: { sujet: { type: "string", title: "Sujet" }, facture: { ...PDF, title: "Facture" } },
};
const TAKES = { required: false, attachments: true };
const NOTE = {
  uri: "appfile://file_note",
  name: "note.txt",
  mime_type: "text/plain",
  size: 3,
};
/** Told what it did, with a file joined to it and another in a field. */
const TOLD: Partial<EnrichedRun> = {
  message: { text: "Trie mes courriels", files: [NOTE] },
  input: { sujet: "Mars", facture: "appfile://file_facture" },
  file_counts: { input: 2, output: 0 },
};

/**
 * The form « Relancer » opens on `run`, whose agent is `agent` at the version it is asked at. Its
 * launches are refused, unless `answer` says otherwise.
 */
async function rerunning(
  run: Partial<EnrichedRun>,
  agent: (version?: string) => { message?: object | null; schema?: object },
  answer: "accepted" | Error | Promise<unknown> = new ApiError("message_too_large", "no", 400),
) {
  const sent: unknown[] = [];
  const page = await view([message(1, null, run)], {
    permissions: MAY,
    agent: (version) => {
      const { message = null, schema = PARAMETERS } = agent(version);
      return {
        message,
        input: {
          ...{ schema, values: {}, locked_fields: [], organization: { values: {} } },
          in_force: { values: {}, sources: {} },
        },
      };
    },
    files: [
      fileFixture({ id: "file_note", name: "note.txt", purpose: "user_upload" }),
      fileFixture({ id: "file_facture", name: "mars.pdf", purpose: "user_upload" }),
    ],
    post: (_path, { params, body }) => {
      sent.push({ ...params.query, ...body });
      if (answer instanceof Error) throw answer;
      return answer === "accepted" ? { id: "run_2", spaceId: "spc_a", warnings: [] } : answer;
    },
  });
  const open = async () => {
    await page.press("Relancer");
    await page.settle();
    return dialogForm(page, mount, [testSpace("spc_a", MAY)], composer);
  };
  return { ...(await open()), page, sent, reopen: open };
}

const REPLAY = { version: "1.0.0", rerun_from: "run_1" };

describe("« Relancer »", () => {
  it("opens on what the run was given, its files by name and size, and sends nothing of it again", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    expect(form.title()).toBe("Lancer Rapport trimestriel");
    expect(form.message()!.value).toBe("Trie mes courriels");
    expect(form.field("root_sujet")!.value).toBe("Mars");
    expect(form.files()).toEqual(["Retirer note.txt", "Retirer mars.pdf"]);
    expect(form.text()).toContain("note.txt3 o");
    expect(form.text()).toContain("mars.pdf12 o");
    await form.submit();
    expect(form.sent).toEqual([REPLAY]);
  });

  it("sends the message whole once it changes, and leaves the parameters to the run", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    await form.write("Classe mes courriels");
    await form.submit();
    await form.press("Retirer note.txt");
    await form.submit();
    expect(form.sent).toEqual([
      { ...REPLAY, message: { text: "Classe mes courriels", files: [NOTE.uri] } },
      { ...REPLAY, message: { text: "Classe mes courriels" } },
    ]);
  });

  it("sends the parameters whole once one changes, and leaves the message to the run", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    await form.type("Avril", "root_sujet");
    await form.submit();
    expect(form.sent).toEqual([
      { ...REPLAY, input: { sujet: "Avril", facture: "appfile://file_facture" } },
    ]);
  });

  it("asks what the version it launches takes, not the one the page shows", async () => {
    const form = await rerunning({ message: null, input: { sujet: "Mars" } }, (version) =>
      version === "1.0.0" ? {} : { message: TAKES, schema: { type: "object", properties: {} } },
    );
    expect(form.message()).toBeUndefined();
    expect(form.field("root_sujet")!.value).toBe("Mars");
  });

  it("asks for the message its agent needs by now, which the run did not have", async () => {
    const form = await rerunning(
      { version_ref: "draft", message: null, input: { sujet: "Mars" } },
      () => ({ message: { required: true, attachments: false } }),
    );
    expect(form.launches()).toBe(false);
    expect(form.text()).toContain("Cet agent a besoin d’un message pour démarrer");
    await form.write("Trie");
    await form.submit();
    expect(form.sent).toEqual([
      { version: "draft", rerun_from: "run_1", message: { text: "Trie" } },
    ]);
  });

  it.each([
    ["asks for a file its agent needs by now", {}, []],
    ["asks for none for a run that continues another", continuing({ id: "run_0" }), [REPLAY]],
  ])("%s", async (_, follows, sent) => {
    const form = await rerunning({ ...TOLD, input: { sujet: "Mars" }, ...follows }, () => ({
      message: TAKES,
      schema: { ...PARAMETERS, required: ["facture"] },
    }));
    await form.submit();
    expect(form.sent).toEqual(sent);
    expect(form.text().includes("Ce champ est requis.")).toBe(sent.length === 0);
  });

  it("does not leave with an emptied message, which the run would give back, and says so", async () => {
    const form = await rerunning(
      { ...TOLD, message: { text: "Trie mes courriels", files: [] } },
      () => ({ message: TAKES }),
    );
    const kept = "Relancer reprend le message du run";
    expect(form.text()).not.toContain(kept);
    await form.write(" ");
    expect(form.launches()).toBe(false);
    expect(form.text()).toContain(kept);
    await form.write("Classe");
    expect(form.launches()).toBe(true);
    expect(form.text()).not.toContain(kept);
  });

  it("opens on the message written in it before, and on the run's once that is emptied", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    await form.write("Classe");
    await form.press("Retirer note.txt");
    await form.close();
    const again = await form.reopen();
    expect(again.message()!.value).toBe("Classe");
    // The parameters start again from the run.
    expect(again.files()).toEqual(["Retirer mars.pdf"]);

    // Left with the form open.
    await form.page.go("/o/acme/s/spc_a/chat");
    expect(again.isOpen()).toBe(false);
    await form.page.go(-1);
    await form.page.settle();
    const back = await form.reopen();
    expect(back.message()!.value).toBe("Classe");
    await back.write("");
    await back.close();
    const last = await form.reopen();
    expect(last.message()!.value).toBe("Trie mes courriels");
    expect(last.files()).toEqual(["Retirer note.txt", "Retirer mars.pdf"]);
  });

  it("says what to do of a file that is somebody else's, and launches again without it", async () => {
    const form = await rerunning(
      TOLD,
      () => ({ message: TAKES }),
      new ApiError(
        "not_found",
        "File 'file_note' not found",
        404,
        undefined,
        undefined,
        undefined,
        "message.files",
      ),
    );
    form.page.queryClient.getMutationCache().config = appClient.getMutationCache().config;
    const toasted = spyOn(toast, "error").mockReturnValue("");
    await form.submit();
    expect(toasted.mock.calls.map(([words]) => words)).toEqual([
      "Un fichier n'existe plus, ou appartient à quelqu'un d'autre. Lancez sans lui, ou avec le vôtre.",
    ]);
    toasted.mockRestore();
    await form.press("Retirer note.txt");
    await form.submit();
    expect(form.sent).toEqual([REPLAY, { ...REPLAY, message: { text: "Trie mes courriels" } }]);
  });

  it("is over once it launches", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }), "accepted");
    await form.write("Classe");
    await form.submit();
    expect(form.sent).toHaveLength(1);
    expect(form.isOpen()).toBe(false);
    expect(drafts.get("rerun:run_1")).toMatchObject({ text: "", files: [] });
  });

  it("is locked while its launch is on its way, once its page is left and opened again", async () => {
    const launched = Promise.withResolvers<never>();
    const form = await rerunning(TOLD, () => ({ message: TAKES }), launched.promise);
    await form.write("Classe");
    await form.submit();
    await form.page.go("/o/acme/s/spc_a/chat");
    await form.page.go(-1);
    await form.page.settle();
    const back = await form.reopen();
    expect(back.isPending()).toBe(true);
    launched.reject(new ApiError("message_too_large", "no", 400));
    await back.settle();
    expect(back.isPending()).toBe(false);
    expect(back.message()!.value).toBe("Classe");
  });

  it("launches no message its agent takes no more, and says what to do", async () => {
    const refused = "que cet agent ne reçoit plus : lancez un nouveau run.";
    const form = await rerunning(TOLD, () => ({ message: null }));
    expect(form.message()).toBeUndefined();
    expect(form.text()).toContain(refused);
    expect(form.launches()).toBe(false);
    await form.submit();
    expect(form.sent).toEqual([]);
    form.unmount();
    form.page.unmount();

    const without = await rerunning({ ...TOLD, message: null }, () => ({ message: null }));
    expect(without.text()).not.toContain(refused);
    expect(without.launches()).toBe(true);
  });

  it("holds its button, focus kept, while it reads what to ask, and opens nothing on a failure", async () => {
    let read = () => {};
    const waits = new Promise<void>((resolve) => (read = resolve));
    const page = await view([message(1, null, { ...TOLD, can_message: false })], {
      permissions: MAY,
      agent: async (version) => {
        if (version !== "1.0.0") return {};
        await waits;
        throw new ApiError("not_found", "gone", 404);
      },
    });
    const button = () => page.buttons().find((each) => nameOf(each) === "Relancer")!;
    await page.press("Relancer");
    await act(() => Bun.sleep(5));
    expect(button().getAttribute("aria-disabled")).toBe("true");
    expect(button().hasAttribute("disabled")).toBe(false);
    read();
    await page.settle();
    expect(button().getAttribute("aria-disabled")).not.toBe("true");
    const { isOpen } = await dialogForm(page, mount, []);
    expect(isOpen()).toBe(false);
  });
});
