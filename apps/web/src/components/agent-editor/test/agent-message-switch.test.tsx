// SPDX-License-Identifier: Apache-2.0

/** The message an agent takes: the manifest is the form's only state, so it and the JSON agree. */

import { describe, expect, it } from "bun:test";
import { act, useState } from "react";
import { Checkbox } from "@appstrate/ui/components/checkbox";
import { Switch } from "@appstrate/ui/components/switch";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { i18nReady } from "../../../i18n.ts";
import { inAcme } from "../../../test/mount-node.tsx";
import { AgentMessageSwitch } from "../agent-message-switch.tsx";

const { mount } = inAcme(installPlainDocument());
await i18nReady;

type Manifest = Record<string, unknown>;
const KEY = "dev.appstrate/interaction";
const declaring = (message: unknown) => ({ _meta: { [KEY]: { message } } });

/** The form open on `manifest`: its boxes by name, and the manifest it holds, as it is saved. */
async function form(manifest: Manifest) {
  function Form() {
    const [held, setHeld] = useState(manifest);
    return (
      <AgentMessageSwitch
        manifest={held}
        onChange={(patch) => setHeld((before) => ({ ...before, ...patch }))}
      />
    );
  }
  const page = await mount(<Form />, []);
  const boxes = () => {
    const names = new Map(
      page
        .elements()
        .filter(({ tagName }) => tagName === "LABEL")
        .map((label) => [label.attributes.get("for"), label.textContent]),
    );
    const given = [...page.propsOf(Switch), ...page.propsOf(Checkbox)];
    return new Map(given.map((box) => [names.get(box.id), box]));
  };
  return {
    shown: () => Object.fromEntries([...boxes()].map(([name, box]) => [name, box.checked])),
    set: (name: string, on: boolean) =>
      act(async () => boxes().get(name)!.onCheckedChange!(on, null as never)),
    saved: () =>
      JSON.parse(JSON.stringify(page.propsOf(AgentMessageSwitch)[0]!.manifest)) as Manifest,
  };
}

describe("AgentMessageSwitch", () => {
  it("shows what the manifest declares, its options once the agent takes a message", async () => {
    const shown = async (manifest: Manifest) => (await form(manifest)).shown();
    expect(await shown({})).toEqual({ "Reçoit un message": false });
    expect(await shown(declaring({}))).toEqual({
      "Reçoit un message": true,
      Obligatoire: false,
      "Pièces jointes": false,
    });
    expect(await shown(declaring({ required: true }))).toEqual({
      "Reçoit un message": true,
      Obligatoire: true,
      "Pièces jointes": false,
    });
    expect(await shown(declaring({ attachments: true }))).toEqual({
      "Reçoit un message": true,
      Obligatoire: false,
      "Pièces jointes": true,
    });
  });

  it("declares a message, then what it may be, and leaves the manifest as it was once off", async () => {
    const { set, saved } = await form({ name: "@acme/writer" });
    await set("Reçoit un message", true);
    expect(saved()).toEqual({ name: "@acme/writer", ...declaring({}) });
    await set("Obligatoire", true);
    expect(saved()).toEqual({ name: "@acme/writer", ...declaring({ required: true }) });
    await set("Pièces jointes", true);
    expect(saved()).toEqual({
      name: "@acme/writer",
      ...declaring({ required: true, attachments: true }),
    });
    await set("Obligatoire", false);
    expect(saved()).toEqual({ name: "@acme/writer", ...declaring({ attachments: true }) });
    await set("Reçoit un message", false);
    expect(saved()).toEqual({ name: "@acme/writer" });
  });

  it("writes `message` alone: every other member of `_meta` stays as it is", async () => {
    const _meta = {
      "com.example/x": { kept: true },
      "dev.appstrate/ui": { color: "rose" },
      [KEY]: { unread: 1 },
    };
    const { set, saved } = await form({ _meta });
    await set("Reçoit un message", true);
    expect(saved()).toEqual({ _meta: { ..._meta, [KEY]: { unread: 1, message: {} } } });
    await set("Reçoit un message", false);
    expect(saved()).toEqual({ _meta });
  });

  it("keeps a member of `message` it does not read", async () => {
    const { set, saved } = await form(declaring({ require: true }));
    await set("Obligatoire", true);
    expect(saved()).toEqual(declaring({ require: true, required: true }));
  });
});
