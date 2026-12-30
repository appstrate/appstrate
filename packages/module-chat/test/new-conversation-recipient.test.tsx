// SPDX-License-Identifier: Apache-2.0

/**
 * Whom a new conversation is for, in the composer of the welcome screen: the host's line, and what
 * it takes out of the composer.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { serializeDirective } from "@appstrate/shared-types/chat/directives";
import type { RecipientSlot } from "../src/ui/runtime-context.ts";
import { Thread } from "../src/ui/thread.tsx";
import { NEW_DRAFT_KEY } from "../src/ui/use-conversation-runtime.ts";
import { conversationHarness } from "./conversation-fixture.tsx";
import { assistantEntry, turnEndEntry, userEntry } from "./thread-fixture.tsx";

const openConversation = conversationHarness();
beforeAll(() => {
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  Object.assign(window, { matchMedia: () => media });
});

async function open({
  entries = [],
  can = () => true,
}: {
  entries?: Parameters<typeof openConversation>[0]["entries"];
  can?: (permission: string) => boolean;
} = {}) {
  let take: Parameters<RecipientSlot>[0]["take"] | undefined;
  const recipient: RecipientSlot = (box) => {
    ({ take } = box);
    return <div data-testid="recipient">Whom it is for</div>;
  };
  const conversation = await openConversation({
    entries,
    host: { can },
    answer: () => Response.json({ object: "list", data: [], hasMore: false }),
    children: (page) => (
      <Thread draftKey={page.draftKey} messageQueue={page.messageQueue} recipient={recipient} />
    ),
  });
  return {
    ...conversation,
    says: () => conversation.at.textContent ?? "",
    taken: () => take?.(),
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
    const contract = new File(["x"], "contrat.pdf");
    page.drafts.write(NEW_DRAFT_KEY, `Relis ${skill} le contrat`, null);
    page.drafts.add(NEW_DRAFT_KEY, contract, { place: null, after: null });
    expect(page.taken()).toEqual({ text: "Relis tone le contrat", files: [contract] });
  });
});
