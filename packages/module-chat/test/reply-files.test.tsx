// SPDX-License-Identifier: Apache-2.0

/** The files the texts of a conversation open: the host's list, opened by the host. */

import { describe, expect, it } from "bun:test";
import { useContext } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  TranscriptFilesContext,
  type TranscriptFiles,
} from "@appstrate/ui/transcript/transcript-files";
import { hasReply, ReplyFilesProvider } from "../src/ui/reply-files.ts";
import { ChatHostProvider, type ConversationFile } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";
import { assistantEntry, stepEntry, userEntry } from "./thread-fixture.tsx";

describe("hasReply", () => {
  it("is false until the assistant wrote something, stored or being written", () => {
    const entries = [userEntry("1", "bonjour"), stepEntry("2", "retry")];
    expect(hasReply({ entries, live: [] })).toBe(false);
    expect(hasReply({ entries: [...entries, assistantEntry("3", "oui")], live: [] })).toBe(true);
    const live = [{ turn_id: "trn_1", message: "m", seq: 1, parts: [] }];
    expect(hasReply({ entries, live })).toBe(true);
  });
});

describe("ReplyFilesProvider", () => {
  const REPORT = { id: "file_report1", name: "report.md", spaceId: "spc_b" };

  /** What the texts of a conversation are given, once its host answered `files`. */
  function given(files: readonly ConversationFile[] | null) {
    const asked: unknown[][] = [];
    const opened: unknown[] = [];
    let seen: TranscriptFiles | null | undefined;
    const Text = () => {
      seen = useContext(TranscriptFilesContext);
      return null;
    };
    const host = testHost({
      openFile: (file) => opened.push(file),
      useConversationFiles: (...args) => (asked.push(args), files),
    });
    renderToStaticMarkup(
      <ChatHostProvider value={host}>
        <ReplyFilesProvider conversationId="chs_1" active>
          <Text />
        </ReplyFilesProvider>
      </ChatHostProvider>,
    );
    return { asked, opened, files: seen };
  }

  it("names the conversation's files and opens them through the host", () => {
    const { asked, opened, files } = given([REPORT]);
    expect(asked).toEqual([["chs_1", true]]);
    files!.open(files!.named("report.md")!);
    expect(opened).toEqual([REPORT]);
  });

  it("gives none to a reader of no file", () => {
    expect(given(null).files).toBeNull();
  });
});
