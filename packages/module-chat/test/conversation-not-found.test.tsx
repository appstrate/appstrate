// SPDX-License-Identifier: Apache-2.0

/**
 * A URL naming a conversation the caller does not have (deleted, or someone
 * else's): the page mounts NO composer. `POST /api/orgs/:orgId/chat` creates a
 * session for any id it does not know, so a composer there re-created the
 * deleted conversation under its old id on the first send.
 *
 * A stored conversation is drawn once both its detail (`sessionQuery`) and its
 * transcript's first page (`useTranscript`, read in an effect) answered; until
 * then the page is its skeleton, which holds no composer. A static render runs
 * no effect, so it sees that skeleton and never the "not found" the transcript's
 * 404 leads to.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { renderToString } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";

import { ChatPage } from "../src/ui/index.tsx";
import { sessionQueryKey } from "../src/ui/sessions.ts";
import { transportOf } from "./fake-request.ts";
import { testHost } from "./test-host.ts";

// `ChatPage` reads the tab's visibility during render; SSR has no `document`.
const realDocument: unknown = Reflect.get(globalThis, "document");
beforeAll(() => {
  Object.assign(globalThis, {
    document: { visibilityState: "visible", addEventListener() {}, removeEventListener() {} },
  });
});
afterAll(() => {
  if (realDocument === undefined) Reflect.deleteProperty(globalThis, "document");
  else Object.assign(globalThis, { document: realDocument });
});

/** The spaces the chat acts in. */
const ACTING = ["spc_a"];

/** The host's services, as the shell passes them. */
const {
  openThreadItem,
  canIn,
  attachTarget,
  modelConfigs,
  modelCredentials,
  formatBytes,
  lang,
  modelCompaction,
  onPackagesChanged,
  deleteMemory,
  ProposalCard,
  renderSpaces,
  runHref,
  packageHref,
  orgHref,
  assistantSettings,
  useSpaceLabelOf,
} = testHost();
const HOST_PROPS = {
  newConversationId: "chs_new",
  assistantModel: null,
  onOpenFile: () => {},
  onOpenThreadItem: openThreadItem,
  replyTrace: { shown: null, open: () => {} },
  modelConfigs,
  modelCredentials,
  formatBytes,
  lang,
  modelCompaction,
  onPackagesChanged,
  deleteMemory,
  ProposalCard,
  canIn,
  attachTarget,
  renderSpaces,
  runHref,
  packageHref,
  orgHref,
  assistantSettings,
  useSpaceLabelOf,
};

const transport = transportOf(() => ({ "X-Org-Id": "org_1", "X-Space-Id": "spc_a" }));

/** Seeds the conversation's detail, so the render is the answer and not a fetch. */
function render(detail: unknown, can: (permission: string) => boolean): string {
  const qc = new QueryClient();
  qc.setQueryData(sessionQueryKey("org_1", "chs_gone"), detail);
  return renderToString(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <ChatPage
          transport={transport}
          conversationId="chs_gone"
          onConversationChange={() => {}}
          useFileImageSrc={() => null}
          useConversationFiles={() => []}
          uploadFile={async () => "upload://upl_1"}
          t={(key) => key}
          can={can}
          actingSpaceIds={ACTING}
          {...HOST_PROPS}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/** The composer's field: the Lexical editor, never the skeleton's placeholder text. */
const COMPOSER_FIELD = 'role="textbox"';

describe("a conversation URL the caller has no conversation for", () => {
  it("mounts no composer once its detail answered 404", () => {
    const html = render(null, () => true);
    // Its skeleton until the transcript answers too, then the "not found" page: no composer either way.
    expect(html).toMatch(/aria-label="conversation\.loading"|conversation\.notFound\.title/);
    expect(html).not.toContain(COMPOSER_FIELD);
  });

  it("mounts no composer for a conversation that exists either, until its transcript is read", () => {
    const html = render(
      { id: "chs_gone", skills: { skill_discovery: true, pins: [] } },
      () => true,
    );
    expect(html).toContain('aria-label="conversation.loading"');
    expect(html).not.toContain(COMPOSER_FIELD);
  });

  it("never calls a conversation minted on this page not found", () => {
    // Bare `/chat`: the id is the host's and has no row until its first turn
    // is admitted. A refused first send leaves the list row behind, and the
    // detail reconcile then writes its 404 (`null`) into this cache entry —
    // which must not replace the user's message, its error and Retry.
    const qc = new QueryClient();
    qc.setQueryDefaults(["get", "/api/orgs/{orgId}/chat/sessions/{id}"], { initialData: null });
    const html = renderToString(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <ChatPage
            transport={transport}
            conversationId={null}
            onConversationChange={() => {}}
            useFileImageSrc={() => null}
            useConversationFiles={() => []}
            uploadFile={async () => "upload://upl_1"}
            t={(key) => key}
            can={() => true}
            actingSpaceIds={ACTING}
            {...HOST_PROPS}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    expect(html).not.toContain("conversation.notFound.title");
    expect(html).not.toContain('aria-label="conversation.loading"');
    // Guards the assertions above: the harness does mount the composer.
    expect(html).toContain(COMPOSER_FIELD);
  });
});

describe("a new conversation", () => {
  const welcome = (spaceId: string | null) =>
    renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <TooltipProvider>
          <ChatPage
            transport={transportOf(() => ({ "X-Org-Id": "org_1" }), spaceId)}
            conversationId={null}
            onConversationChange={() => {}}
            useFileImageSrc={() => null}
            useConversationFiles={() => []}
            uploadFile={async () => "upload://upl_1"}
            t={(key) => key}
            can={() => true}
            actingSpaceIds={ACTING}
            {...HOST_PROPS}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );

  it("says the selected space is not one the chat acts in, and still offers the composer", () => {
    const html = welcome("spc_viewer");
    expect(html).toContain("welcome.spaceNotActing");
    expect(html).toContain("composer.placeholder");
  });

  it("says nothing in a space the chat acts in, or in « Tous les espaces »", () => {
    expect(welcome("spc_a")).not.toContain("welcome.spaceNotActing");
    expect(welcome(null)).not.toContain("welcome.spaceNotActing");
  });
});
