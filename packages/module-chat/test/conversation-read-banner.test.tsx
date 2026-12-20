// SPDX-License-Identifier: Apache-2.0

/** A conversation read in part: said above its thread, with a retry that is off while it runs. */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConversationReadBanner } from "../src/ui/conversation-read-banner.tsx";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";

const render = (retrying: boolean) =>
  renderToStaticMarkup(
    <ChatHostProvider value={testHost({ t: (key) => key })}>
      <ConversationReadBanner onRetry={() => {}} retrying={retrying} />
    </ChatHostProvider>,
  );

describe("ConversationReadBanner", () => {
  it("says the conversation is partial, in the reader's words, with a retry", () => {
    const html = render(false);
    expect(html).toContain('role="alert"');
    expect(html).toContain("conversation.readFailed.partial");
    expect(html).toContain("conversation.loadFailed.retry");
    expect(html).not.toMatch(/<button[^>]*disabled=""/);
  });

  it("keeps its retry off while one runs", () => {
    expect(render(true)).toMatch(/<button[^>]*disabled=""/);
  });
});
