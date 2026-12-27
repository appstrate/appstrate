// SPDX-License-Identifier: Apache-2.0

/** A launched run's end in the thread: why the assistant did not take it up, when the platform says. */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { RunNotice } from "@appstrate/shared-types/chat/run-notice";
import { RunNoticeBlock } from "../src/ui/run-notice.tsx";
import { ChatHostProvider } from "../src/ui/runtime-context.ts";
import { parseTurnEnd } from "../src/ui/turn-end.ts";
import { testHost } from "./test-host.ts";

const NOTICE: RunNotice = {
  runId: "run_1",
  spaceId: "spc_1",
  packageId: null,
  status: "success",
  files: [],
};
const draw = (more: object = {}) =>
  renderToStaticMarkup(
    <ChatHostProvider value={testHost()}>
      <RunNoticeBlock notice={{ ...NOTICE, ...more }} />
    </ChatHostProvider>,
  );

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
