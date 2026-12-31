// SPDX-License-Identifier: Apache-2.0

/** Whom a new conversation is for: the host's line, in the composer of the welcome screen. */

import { beforeAll, describe, expect, it } from "bun:test";
import { Thread } from "../src/ui/thread.tsx";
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
  const conversation = await openConversation({
    entries,
    host: { can },
    answer: () => Response.json({ object: "list", data: [], hasMore: false }),
    children: (page) => (
      <Thread
        draftKey={page.draftKey}
        messageQueue={page.messageQueue}
        recipient={<div>Whom it is for</div>}
      />
    ),
  });
  return { says: () => conversation.at.textContent ?? "" };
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
});
