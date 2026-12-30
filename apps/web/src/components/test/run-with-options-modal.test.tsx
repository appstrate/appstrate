// SPDX-License-Identifier: Apache-2.0

/** « Lancer avec options… »: the message and the parameters of the version picked, sent beside the options. */

import { describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { AgentDetail } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { reporter } from "../../test/agent-detail.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { dialogForm } = await import("../../test/dialog-form.tsx");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { AgentActions } = await import("../package-detail/agent-actions.tsx");
const { PackageActionsMenu } = await import("../package-detail/package-actions-menu.tsx");
const { AgentVersionField } = await import("../package-version-select.tsx");
// Loaded here: the first test that draws a form would wait for it.
await import("@appstrate/ui/schema-form");

await i18nReady;
await i18n.changeLanguage("fr");

const { mount, spies } = inAcme(container);
const SPACES = [testSpace("spc_a", ["agents:read", "agents:run"])];
const MESSAGE = "launch-message";
const FILES = "launch-message_files";
const input: AgentDetail["input"] = {
  schema: { type: "object", properties: { sujet: { type: "string", title: "Sujet" } } },
  values: {},
  locked_fields: [],
  organization: { values: {} },
  in_force: { values: {}, sources: {} },
};

/** The dialog of an agent whose published versions take the `versions` given, and what it sends. */
async function opened(
  versions: Record<string, AgentDetail["message"]>,
  answer: () => unknown = () => ({ id: "run_1", spaceId: "spc_a", warnings: [] }),
) {
  const sent: { version?: string; body: unknown }[] = [];
  const nothing = {
    ...{ object: "list", data: [], total: 0, hasMore: false, spaces: [], packages: {} },
    in_force: { value: { modelId: null, generation: null } },
  };
  spies.push(
    spyOn(client, "GET").mockImplementation((async (
      path: string,
      { params }: { params?: { query?: { version?: string } } } = {},
    ) => ({
      data:
        path === "/api/packages/agents/{scope}/{name}"
          ? reporter({
              space_ids: ["spc_a"],
              home_space_id: "spc_a",
              active: true,
              input,
              message: versions[params?.query?.version ?? "published"] ?? null,
            })
          : nothing,
      response: new Response(),
    })) as never),
    spyOn(client, "POST").mockImplementation((async (
      path: string,
      { params, body }: { params: { query?: { version?: string } }; body: { name: string } },
    ) => {
      if (path === "/api/uploads") {
        return { data: { uri: `upload://${body.name}`, url: "https://storage.test/put" } };
      }
      sent.push({ version: params.query?.version, body: JSON.parse(JSON.stringify(body)) });
      return { data: answer() };
    }) as never),
    spyOn(globalThis, "fetch").mockImplementation((async () => new Response()) as never),
  );
  const page = await mount(
    <AgentActions packageId="@acme/reporter" />,
    SPACES,
    "/o/acme/s/spc_a/agents/@acme/reporter",
  );
  const entry = page
    .propsOf(PackageActionsMenu)[0]!
    .sections!.flatMap(({ entries }) => entries)
    .find(({ label }) => label === "Lancer avec options…")!;
  await act(async () => entry.onSelect!());
  const form = await dialogForm(page, mount, SPACES);
  return {
    ...form,
    sent,
    pickVersion: async (version: string) => {
      await act(async () => form.propsOf(AgentVersionField)[0]!.onChange(version));
      await form.settle();
    },
  };
}

const TAKES = { required: false, attachments: true };
const note = new File(["x"], "note.pdf", { type: "application/pdf" });

describe("« Lancer avec options… »", () => {
  it("sends the message beside the options, and the parameters changed apart", async () => {
    const form = await opened({ published: TAKES });
    expect(form.title()).toBe("Lancer Rapporteur avec options");
    expect(form.text()).toMatch(/Message à Rapporteur.*Joindre au message.*Sujet/);
    expect(form.launches()).toBe(true);
    await form.type("Trie mes courriels", MESSAGE);
    await form.pick(FILES, note);
    await form.settle();
    await form.submit();
    await form.type("Mars", "root_sujet");
    await form.submit();
    const message = { text: "Trie mes courriels", files: ["upload://note.pdf"] };
    expect(form.sent).toEqual([
      { version: "published", body: { message } },
      { version: "published", body: { message, input: { sujet: "Mars" } } },
    ]);
  });

  it("asks what the version picked takes, and gives back what was written once it takes it", async () => {
    const form = await opened({
      published: TAKES,
      "1.0.0": { required: true, attachments: false },
    });
    await form.pick(FILES, note);
    await form.settle();
    await form.pickVersion("1.0.0");
    expect(form.text()).toContain("L’agent ne prend pas de fichier : celui-ci ne sera pas envoyé.");
    expect(form.launches()).toBe(false);
    await form.type("Bonjour", MESSAGE);
    expect(form.launches()).toBe(true);
    await form.pickVersion("0.9.0");
    expect(form.field(MESSAGE)).toBeUndefined();
    expect(form.launches()).toBe(true);
    await form.submit();
    expect(form.sent).toEqual([{ version: "0.9.0", body: {} }]);
    await form.pickVersion("published");
    expect(form.field(MESSAGE)!.value).toBe("Bonjour");
    expect(form.files()).toEqual(["Retirer note.pdf"]);
  });

  it("keeps everything of a launch that is refused", async () => {
    const form = await opened({ published: TAKES }, () => {
      throw new ApiError("message_too_large", "no", 400);
    });
    await form.type("Un long message", MESSAGE);
    await form.pick(FILES, note);
    await form.settle();
    await form.type("Mars", "root_sujet");
    await form.submit();
    expect(form.sent).toHaveLength(1);
    expect(form.isOpen()).toBe(true);
    expect(form.field(MESSAGE)!.value).toBe("Un long message");
    expect(form.files()).toEqual(["Retirer note.pdf"]);
    expect(form.field("root_sujet")!.value).toBe("Mars");
  });
});
