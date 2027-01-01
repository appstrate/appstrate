// SPDX-License-Identifier: Apache-2.0

/** « Relancer » on a run's page: a form that opens on what the run was given, and sends what changed. */

import { describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { toast } from "sonner";
import { strippedDataUri } from "@appstrate/core/file-uri";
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
const { toldOf } = await import("../../test/attach-files.ts");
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

interface Taken {
  message?: object | null;
  schema?: object;
  locked_fields?: string[];
  /** What the space gives its fields. */
  values?: Record<string, unknown>;
}

/**
 * The form « Relancer » opens on `run`, whose agent is `agent` at the version it is asked at, on the
 * page `shown` says. Its launches are refused, unless `answer` says otherwise.
 */
async function rerunning(
  run: Partial<EnrichedRun>,
  agent: (version?: string) => Taken,
  answer: "accepted" | Error | Promise<unknown> = new ApiError("message_too_large", "no", 400),
  shown: Parameters<typeof view>[1] = {},
) {
  const sent: unknown[] = [];
  const page = await view([message(1, null, run)], {
    permissions: MAY,
    agent: (version) => {
      const { message = null, schema = PARAMETERS, ...settings } = agent(version);
      const { locked_fields = [], values = {} } = settings;
      const sources = Object.fromEntries(Object.keys(values).map((key) => [key, "space"]));
      return { message, input: { schema, locked_fields, in_force: { values, sources } } };
    },
    files: [
      fileFixture({ id: "file_note", name: "note.txt", purpose: "user_upload" }),
      fileFixture({ id: "file_facture", name: "mars.pdf", purpose: "user_upload" }),
    ],
    post: (path, { params, body }) => {
      if (path === "/api/uploads") {
        return { uri: `upload://${body.name}`, url: "https://storage.test/put" };
      }
      sent.push({ ...params.query, ...body });
      if (answer instanceof Error) throw answer;
      return answer === "accepted" ? { id: "run_2", spaceId: "spc_a", warnings: [] } : answer;
    },
    ...shown,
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
  it("opens on what the run was given, its files in the box, and sends nothing of it again", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    expect(form.title()).toBe("Lancer Rapport trimestriel");
    expect(form.message()!.value).toBe("Trie mes courriels");
    expect(form.field("root_sujet")!.value).toBe("Mars");
    expect(form.files()).toEqual(["Retirer note.txt", "Retirer mars.pdf"]);
    expect(form.text()).toMatch(/note\.txt3 o.*Facture.*mars\.pdf12 o/);
    expect(!!form.field("root_facture")).toBe(false);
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

  it("sends the parameters whole while one differs, and leaves the message to the run", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    await form.type("Avril", "root_sujet");
    await form.submit();
    await form.type("Mars", "root_sujet");
    await form.submit();
    expect(form.sent).toEqual([
      { ...REPLAY, input: { sujet: "Avril", facture: "appfile://file_facture" } },
      REPLAY,
    ]);
  });

  it("gives an emptied field, once left, the value the agent has for it, not the run's", async () => {
    const values = { sujet: "Hebdo" };
    const form = await rerunning(TOLD, () => ({ message: TAKES, values }));
    await form.press("Avancé");
    expect(form.field("root_sujet")!.value).toBe("Mars");
    await form.type("", "root_sujet");
    await form.submit();
    await form.blur();
    expect(form.field("root_sujet")!.value).toBe("Hebdo");
    await form.submit();
    const input = { facture: "appfile://file_facture" };
    // Sent without the field, the input takes the agent's value too.
    expect(form.sent).toEqual([
      { ...REPLAY, input },
      { ...REPLAY, input: { ...input, sujet: "Hebdo" } },
    ]);
  });

  it("sends the parameters whole once a field lost its file, or was given another", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    await form.press("Retirer mars.pdf");
    await form.submit();
    await form.attachTo("Facture", new File(["x"], "avril.pdf", { type: "application/pdf" }));
    await form.settle();
    await form.submit();
    expect(form.sent).toEqual([
      { ...REPLAY, input: { sujet: "Mars" } },
      { ...REPLAY, input: { sujet: "Mars", facture: "upload://avril.pdf" } },
    ]);
  });

  it.each<[string, () => Parameters<typeof view>[1]]>([
    [
      "could not be read",
      () => {
        const filesHeld = Promise.reject(new ApiError("internal_error", "no", 500));
        filesHeld.catch(() => {});
        return { filesHeld };
      },
    ],
    [
      "are not for its reader to read",
      () => ({ permissions: MAY.filter((may) => may !== "files:read") }),
    ],
  ])("opens all the same when the files of the run %s, each by its address", async (_, shown) => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }), undefined, shown());
    // Nothing says that its field does not take it.
    expect(form.files()).toEqual(["Retirer note.txt", "Retirer file_facture"]);
    expect(form.text()).not.toContain("Formats acceptés");
    expect(form.launches()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([REPLAY]);
  });

  it("waits for no list of files when those of the run came with its message, which names them", async () => {
    const run = { ...TOLD, input: { sujet: "Mars" }, file_counts: { input: 1, output: 0 } };
    const filesHeld = new Promise(() => {});
    const form = await rerunning(run, () => ({ message: TAKES }), undefined, { filesHeld });
    expect(form.files()).toEqual(["Retirer note.txt"]);
  });

  it("names a file sent inside the input, which goes back as it is", async () => {
    const facture = strippedDataUri("application/pdf", "bail.pdf");
    const form = await rerunning({ ...TOLD, input: { sujet: "Mars", facture } }, () => ({
      message: TAKES,
    }));
    expect(form.files()).toEqual(["Retirer note.txt", "Retirer bail.pdf"]);
    await form.submit();
    await form.type("Avril", "root_sujet");
    await form.submit();
    expect(form.sent).toEqual([REPLAY, { ...REPLAY, input: { sujet: "Avril", facture } }]);
  });

  it.each<[string, Taken]>([
    ["is no more", { schema: { type: "object", properties: {} } }],
    ["the space decides of", { locked_fields: ["facture"] }],
  ])("leaves out of the box the file of a field that %s", async (_, agent) => {
    const form = await rerunning(TOLD, () => ({ message: TAKES, ...agent }));
    expect(form.files()).toEqual(["Retirer note.txt"]);
    await form.submit();
    expect(form.sent).toEqual([REPLAY]);
  });

  it("launches with a file its field takes no more, and judges one chosen since", async () => {
    const photo = { id: "file_photo", name: "photo.png", mime: "image/png" };
    const run = { ...TOLD, input: { sujet: "Mars", facture: "appfile://file_photo" } };
    const files = [fileFixture({ ...photo, purpose: "user_upload" })];
    const form = await rerunning(run, () => ({ message: TAKES }), undefined, { files });
    expect(form.files()).toEqual(["Retirer note.txt", "Retirer photo.png"]);
    expect(form.launches()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([REPLAY]);

    await form.attachTo("Facture", new File(["x"], "scan.png", { type: "image/png" }));
    await form.settle();
    expect(form.text()).toContain("scan.png. Formats acceptés : .pdf");
    expect(form.text()).not.toContain("photo.png. ");
    expect(form.launches()).toBe(false);
  });

  it("has a file of its message taken away, once that takes none and no field is for it", async () => {
    const message = { required: false, attachments: false };
    const form = await rerunning(TOLD, () => ({ message }));
    expect(form.text()).toContain("note.txt. Ne peut pas être joint ici");
    expect(form.launches()).toBe(false);
    await form.press("Retirer note.txt");
    await form.submit();
    expect(form.sent).toEqual([{ ...REPLAY, message: { text: "Trie mes courriels" } }]);
  });

  it("leaves its files to the form of an agent that takes no message, and sends them as the form does", async () => {
    const schema = {
      ...PARAMETERS,
      properties: { ...PARAMETERS.properties, annexe: { ...PDF, title: "Annexe" } },
    };
    // Given by the space since: the run had none.
    const values = { annexe: "appfile://file_annexe" };
    const form = await rerunning({ ...TOLD, message: null }, () => ({ schema, values }));
    await form.press("Avancé");
    expect(form.files()).toEqual(["Retirer mars.pdf", "Retirer file_annexe"]);
    await form.submit();
    await form.press("Retirer mars.pdf");
    await form.submit();
    expect(form.sent).toEqual([REPLAY, { ...REPLAY, input: { sujet: "Mars", ...values } }]);
  });

  describe("a file field the settings have files for", () => {
    const LEASE = "appfile://file_bail";
    const schema = {
      type: "object",
      properties: {
        ...PARAMETERS.properties,
        pieces: { type: "array", items: PDF, title: "Pièces" },
      },
    };
    const values = { facture: "appfile://file_avril", pieces: ["appfile://file_avril"] };
    const given = (input: object) => ({ message: null, input: { sujet: "Mars", ...input } });
    const IN_SETTINGS = "Fourni par les réglages de l’agent";

    it.each([
      [
        "has none once emptied, when it takes several",
        "Pièces",
        { pieces: [LEASE] },
        { pieces: [] },
      ],
      ["has none when the run was given none", "Pièces", { pieces: [] }, { pieces: [] }],
      ["has theirs when the run was not given it", "Pièces", {}, {}],
      ["has theirs once emptied, when it takes one", "Facture", { facture: LEASE }, {}],
    ])("%s, and says so", async (_, title, input, sent) => {
      const form = await rerunning(given(input), () => ({ message: TAKES, schema, values }));
      await form.submit();
      for (const remove of form.files()) await form.press(remove);
      // Theirs serve where nothing is sent.
      expect(toldOf(form, title)!.includes(IN_SETTINGS)).toBe(!("pieces" in sent));
      await form.type("Avril", "root_sujet");
      await form.submit();
      expect(form.sent).toEqual([REPLAY, { ...REPLAY, input: { sujet: "Avril", ...sent } }]);
    });

    it("is asked for once emptied, when it takes several and needs one", async () => {
      const agent = { message: TAKES, schema: { ...schema, required: ["pieces"] }, values };
      const form = await rerunning(given({ pieces: [LEASE] }), () => agent);
      expect(form.launches()).toBe(true);
      await form.press("Retirer file_bail");
      expect(form.text()).toContain("À remplir : Pièces.");
      expect(form.launches()).toBe(false);
      expect(toldOf(form, "Pièces")).not.toContain(IN_SETTINGS);
    });
  });

  it.each<[string, object | null, object, object]>([
    ["in fields the run was not given", null, {}, { papier: "A4" }],
    ["under the box of a message", TAKES, {}, { papier: "A4" }],
    ["beside what it was given", null, { options: { ton: "vif" } }, { ton: "vif", papier: "A4" }],
  ])("sends what its form writes by itself, as shown, %s", async (_, message, given, options) => {
    const papier = { type: "string", default: "A4" };
    const added = {
      canal: { type: "string", const: "web" },
      options: { type: "object", properties: { papier, ton: { type: "string" } } },
    };
    const schema = { type: "object", properties: { ...PARAMETERS.properties, ...added } };
    const run = { message: null, input: { sujet: "Mars", ...given } };
    const form = await rerunning(run, () => ({ message, schema }));
    await form.submit();
    expect(form.sent).toEqual([{ ...REPLAY, input: { sujet: "Mars", canal: "web", options } }]);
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
    ["waits for a file its agent needs by now, and names it", {}, []],
    ["asks for none for a run that continues another", continuing({ id: "run_0" }), [REPLAY]],
  ])("%s", async (_, follows, sent) => {
    const form = await rerunning({ ...TOLD, input: { sujet: "Mars" }, ...follows }, () => ({
      message: TAKES,
      schema: { ...PARAMETERS, required: ["facture"] },
    }));
    expect(form.text().includes("À remplir : Facture.")).toBe(sent.length === 0);
    expect(form.launches()).toBe(sent.length > 0);
    await form.submit();
    expect(form.sent).toEqual(sent);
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

  it("opens on what its box held before, and on what the run was given once that is emptied", async () => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }));
    await form.write("Classe");
    await form.press("Retirer mars.pdf");
    await form.type("Avril", "root_sujet");
    await form.close();
    const again = await form.reopen();
    expect(again.message()!.value).toBe("Classe");
    expect(again.files()).toEqual(["Retirer note.txt"]);
    // The parameters under it start again from the run.
    expect(again.field("root_sujet")!.value).toBe("Mars");

    // Left with the form open.
    await form.page.go("/o/acme/s/spc_a/chat");
    expect(again.isOpen()).toBe(false);
    await form.page.go(-1);
    await form.page.settle();
    const back = await form.reopen();
    expect(back.message()!.value).toBe("Classe");
    await back.write("");
    await back.press("Retirer note.txt");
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

  it.each([
    ["what the run was told", TOLD.message!.text],
    ["something else", "Classe"],
  ])("is over once it launches, told %s", async (_, text) => {
    const form = await rerunning(TOLD, () => ({ message: TAKES }), "accepted");
    await form.write(text);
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
