// SPDX-License-Identifier: Apache-2.0

/**
 * What the thread says with no message to tell it: a launched run's end, an accepted change of
 * settings, and why the assistant did not take it up, when the platform says.
 */

import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { RunNotice } from "@appstrate/shared-types/chat/run-notice";
import { ProposalNoticeBlock, RunNoticeBlock } from "../src/ui/run-notice.tsx";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { isNoticeTurn, parseTurnEnd } from "../src/ui/turn-end.ts";
import { testHost } from "./test-host.ts";

const NOTICE: RunNotice = {
  runId: "run_1",
  spaceId: "spc_1",
  packageId: null,
  status: "success",
  files: [],
};
const host = testHost({
  assistantSettings: <a href="/assistant" />,
  t: (key, params) => (params?.integration ? `${key}(${params.integration})` : key),
});
const render = (notice: ReactNode) =>
  renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ChatHostProvider value={host}>{notice}</ChatHostProvider>
    </QueryClientProvider>,
  );
const draw = (more: object = {}) => render(<RunNoticeBlock notice={{ ...NOTICE, ...more }} />);

describe("the end of a run launched earlier", () => {
  it("says why the assistant could not go on, for each reason the platform gives", () => {
    const reasons = {
      author_left: "authorLeft",
      chat_not_allowed: "chatNotAllowed",
      no_model: "noModel",
      usage_refused: "usageRefused",
      integration_unavailable: "integrationUnavailable",
      too_many: "tooMany",
    };
    for (const [reason, key] of Object.entries(reasons)) {
      expect(draw({ reason })).toContain(`turn.notice.reason.${key}`);
    }
  });

  it("says nothing more without one, or with one it does not know", () => {
    expect(draw()).not.toContain("turn.notice.reason");
    const read = parseTurnEnd({ run_notice: { ...NOTICE, reason: "later" } }).runNotice;
    expect(draw(read)).toBe(draw());
  });
});

describe("an accepted change of settings no message was opened on", () => {
  const read = (more: object = {}) =>
    parseTurnEnd({ proposal_notice: { proposal_ids: ["prp_1"], ...more } });
  const drawn = (more?: object) =>
    render(<ProposalNoticeBlock notice={read(more).proposalNotice!} />);

  it("says so, why, and how to go on", () => {
    const html = drawn({ reason: "usage_refused" });
    expect(html).toContain("turn.notice.proposal");
    expect(html).toContain("turn.notice.reason.usageRefused");
    expect(html).toContain("turn.notice.proposal.resume");
    expect(drawn()).not.toContain("turn.notice.reason");
  });

  it("names the integration that was missing and links the assistant's page, as a run's end does", () => {
    const missing = { reason: "integration_unavailable", integration: "@acme/docs" };
    for (const html of [drawn(missing), draw(missing)]) {
      expect(html).toContain("turn.notice.reason.integrationUnavailable(@acme/docs)");
      expect(html).toContain('href="/assistant"');
    }
    expect(drawn({ reason: "usage_refused" })).not.toContain('href="/assistant"');
  });

  it("is a notice, as a run's end is, and nothing else is", () => {
    expect(isNoticeTurn(read())).toBe(true);
    expect(isNoticeTurn(parseTurnEnd({ run_notice: NOTICE }))).toBe(true);
    expect(isNoticeTurn(parseTurnEnd({ finish_reason: "stop" }))).toBe(false);
    expect(parseTurnEnd({ proposal_notice: { proposal_ids: [] } }).proposalNotice).toBeUndefined();
  });
});
