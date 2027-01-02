// SPDX-License-Identifier: Apache-2.0

/**
 * The composer's field through the real thread (SSR): a Lexical editor, not a textarea, named and
 * hinted as the textarea was, which the `/` menu and the directive chips are built on.
 */

import { describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { Thread } from "../src/ui/thread.tsx";
import { createMessageQueue } from "../src/ui/message-queue.ts";
import { testHost } from "./test-host.ts";
import { ThreadRuntime } from "./thread-fixture.tsx";

/** The thread of a new conversation, `written` in its field. */
function draw(written = "") {
  const host = testHost({ modelLabel: "Claude" });
  host.drafts.write("new", written, null);
  return renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={host}>
        <ThreadRuntime messages={[]}>
          <Thread draftKey="new" messageQueue={createMessageQueue()} />
        </ThreadRuntime>
      </ChatHostProvider>
    </QueryClientProvider>,
  );
}

describe("the composer's field", () => {
  const html = draw();

  it("is a named textbox that is not a textarea", () => {
    expect(html).toContain('role="textbox"');
    expect(html).toContain('contentEditable="true"');
    expect(html).toContain('aria-label="composer.placeholder"');
    expect(html).not.toContain("<textarea");
  });

  it("stands beside the composer's tools", () => {
    expect(html).toContain('data-testid="composer-settings-trigger"');
  });

  it("draws no menu until a / opens it", () => {
    expect(html).not.toContain("slash.loading");
    expect(html).not.toContain("slash-menu");
  });

  it("shows the model in its placeholder, until something is written", () => {
    expect(html).toContain("composer.placeholderModel");
    expect([html, draw("bonjour")].map((page) => page.includes(">Claude<"))).toEqual([true, false]);
  });
});
