// SPDX-License-Identifier: Apache-2.0

/**
 * The connect card's states that a first render decides, inside the real assistant-ui runtime (the
 * card reads its own message and the turns after it). SSR only, like `reasoning-group.test.tsx`.
 *
 * - #1830: a started run's offer is minted at launch but its card shows when the run ends, by
 *   which time the link may have lapsed. An expired card says so and offers no button.
 * - An offer is taken once a resume turn for its package follows it, and by nothing else: one more
 *   connection to an integration already connected keeps its button.
 */

import { describe, expect, it } from "bun:test";

import type { PublicTranscriptEntry } from "@appstrate/core/transcript";

import { renderConnectCard } from "./connect-card-render.tsx";
import { userEntry } from "./thread-fixture.tsx";
import { OAuthConnectCard } from "../src/ui/oauth-connect-card.tsx";

const GMAIL = "@appstrate/gmail";

/** The user entry a connect card sends once its connection lands. */
const resume = (packageId: string): PublicTranscriptEntry =>
  userEntry(`resume_${packageId}`, [
    { type: "text", content: "connected" },
    { type: "integration_resumed", packageId },
  ]);

/** The card of the turn's assistant message, with `after` following it in the thread. */
const render = ({
  expiresAt,
  after,
}: { expiresAt?: string; after?: PublicTranscriptEntry[] } = {}) =>
  renderConnectCard(
    <OAuthConnectCard
      authUrl="https://app/api/integrations/connect/start?token=t"
      packageId={GMAIL}
      runStarted
      expiresAt={expiresAt}
    />,
    after,
  );

describe("OAuthConnectCard expiry", () => {
  it("shows a lapsed link as expired, with no connect button", () => {
    const html = render({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(html).toContain("connect.expired");
    expect(html).not.toContain("<button");
  });

  it("keeps the connect button while the link is live, or when its expiry is unknown", () => {
    for (const expiresAt of [new Date(Date.now() + 60_000).toISOString(), undefined]) {
      const html = render({ expiresAt });
      expect(html).toContain("connect.start");
      expect(html).not.toContain("connect.expired");
    }
  });
});

describe("OAuthConnectCard taken offer", () => {
  it("is connected, with no button, once a resume turn for its package follows it", () => {
    const html = render({ after: [resume(GMAIL)] });
    expect(html).toContain("connect.connected");
    expect(html).not.toContain("<button");
  });

  it("keeps its button after another package's resume", () => {
    const html = render({ after: [resume("@appstrate/slack")] });
    expect(html).toContain("connect.start");
    expect(html).not.toContain("connect.connected");
  });
});
