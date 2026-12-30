// SPDX-License-Identifier: Apache-2.0

/**
 * Whom a new conversation is for, in the composer of the welcome screen: the host's line, what it
 * takes out of the composer, and what a composer starts with.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { UPLOAD_MAX_BYTES } from "@appstrate/core/storage";
import { serializeDirective } from "@appstrate/shared-types/chat/directives";
import type { NewMessage } from "../src/ui/composer-draft.ts";
import type { AttachTarget, RecipientSlot } from "../src/ui/runtime-context.ts";
import { Thread } from "../src/ui/thread.tsx";
import { conversationHarness } from "./conversation-fixture.tsx";
import { assistantEntry, turnEndEntry, userEntry } from "./thread-fixture.tsx";

const openConversation = conversationHarness();
beforeAll(() => {
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  Object.assign(window, { matchMedia: () => media });
});

const file = (name: string, size?: number) =>
  Object.defineProperties(new File(["x"], name), size ? { size: { value: size } } : {});

async function open({
  entries = [],
  initialDraft,
  can = () => true,
  attachTarget = { spaceId: "spc_me" },
}: {
  entries?: Parameters<typeof openConversation>[0]["entries"];
  initialDraft?: NewMessage;
  can?: (permission: string) => boolean;
  attachTarget?: AttachTarget;
} = {}) {
  let take: Parameters<RecipientSlot>[0]["take"] | undefined;
  const recipient: RecipientSlot = (box) => {
    ({ take } = box);
    return <div data-testid="recipient">Whom it is for</div>;
  };
  const conversation = await openConversation({
    entries,
    host: {
      can,
      get attachTarget() {
        return attachTarget;
      },
    },
    answer: () => Response.json({ object: "list", data: [], hasMore: false }),
    children: (page) => (
      <Thread messageQueue={page.messageQueue} recipient={recipient} initialDraft={initialDraft} />
    ),
  });
  const composer = () => conversation.page.aui.composer;
  return {
    ...conversation,
    composer,
    says: () => conversation.at.textContent ?? "",
    taken: () => take?.(),
    reaches: (target: AttachTarget) => {
      attachTarget = target;
    },
  };
}

describe("whom a new conversation is for", () => {
  it("is said in the composer of an empty conversation, and in no other", async () => {
    const empty = await open();
    expect(empty.says()).toContain("Whom it is for");
    const written = await open({
      entries: [userEntry("1", "salut"), assistantEntry("2", "bonjour"), turnEndEntry("3")],
    });
    expect(written.says()).not.toContain("Whom it is for");
  });

  it("is not said to who may not write", async () => {
    const page = await open({ can: (permission) => permission !== "chat:write" });
    expect(page.says()).toContain("composer.readOnly");
    expect(page.says()).not.toContain("Whom it is for");
  });

  it("takes what the composer holds, the names its `/` chose as words", async () => {
    const page = await open();
    const skill = serializeDirective({ type: "skill", label: "tone", id: "@acme/tone" });
    const contract = file("contrat.pdf");
    await page.act(() => page.composer().setText(`Relis ${skill} le contrat`));
    await page.act(() => void page.composer().addAttachment(contract));
    expect(page.taken()).toEqual({ text: "Relis tone le contrat", files: [contract] });
  });
});

describe("what a new conversation's composer starts with", () => {
  const held = (page: Awaited<ReturnType<typeof open>>) => {
    const { text, attachments } = page.composer().getState();
    return [text, ...attachments.map(({ name }) => name)];
  };

  it("is the text and the files of its draft, which it says nothing of", async () => {
    const page = await open({
      initialDraft: { text: "Résume", files: [file("mars.pdf"), file("avril.pdf")] },
    });
    expect(held(page)).toEqual(["Résume", "mars.pdf", "avril.pdf"]);
    expect(page.says()).not.toContain("upload.tooLarge");
  });

  it("leaves out a file it refuses, and says so whatever comes after it", async () => {
    const page = await open({
      initialDraft: { text: "", files: [file("film.mov", UPLOAD_MAX_BYTES + 1), file("mars.pdf")] },
    });
    expect(held(page)).toEqual(["", "mars.pdf"]);
    expect(page.says()).toContain("upload.tooLarge");
  });

  it("waits until it is known where its files go", async () => {
    const page = await open({
      attachTarget: { unavailable: "loading" },
      initialDraft: { text: "Résume", files: [file("mars.pdf")] },
    });
    expect(held(page)).toEqual([""]);
    page.reaches({ spaceId: "spc_me" });
    await page.show([]);
    expect(held(page)).toEqual(["Résume", "mars.pdf"]);
  });

  it("is not put back once it was edited away", async () => {
    const page = await open({ initialDraft: { text: "Résume", files: [] } });
    await page.act(() => page.composer().setText(""));
    await page.show([]);
    expect(held(page)).toEqual([""]);
  });
});
