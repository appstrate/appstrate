// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { convertChatMessage } from "../src/ui/chat-thread.ts";
import { parseResume, rawResumeOf, resumedPartOf } from "../src/ui/resume-metadata.ts";
import { assistantEntry, threadOf, userEntry } from "./thread-fixture.tsx";

const RESUMED = {
  type: "integration_resumed",
  packageId: "@appstrate/gmail",
  name: "Gmail",
  icon: "lucide:mail",
} as const;

describe("a message's resume", () => {
  it("is read off the user message a connect card sent, thread message or assistant-ui one", () => {
    const [message] = threadOf([
      userEntry("u1", [{ type: "text", content: "Gmail connecté" }, RESUMED]),
    ]);
    expect(rawResumeOf(message)).toBe(RESUMED);
    expect(parseResume(rawResumeOf(message))).toEqual({
      packageId: "@appstrate/gmail",
      name: "Gmail",
      icon: "lucide:mail",
    });
    // assistant-ui's message carries no resume of its own: it is read off its source.
    const converted = convertChatMessage(message!);
    expect(JSON.stringify(converted)).not.toContain("integration_resumed");
  });

  it("is none for a message that carries none, or is no user message", () => {
    const thread = threadOf([userEntry("u1", "hi"), assistantEntry("a1", "ok")]);
    expect(rawResumeOf(thread[0])).toBeUndefined();
    expect(rawResumeOf(thread[1])).toBeUndefined();
    expect(rawResumeOf(undefined)).toBeUndefined();
  });

  it("is none when the value is no resume", () => {
    expect(parseResume(undefined)).toBeNull();
    expect(parseResume({ type: "text", content: "x" })).toBeNull();
    expect(parseResume({ type: "integration_resumed", packageId: 1 })).toBeNull();
  });
});

describe("resumedPartOf", () => {
  it("writes the resume as the part its stored entry holds, and reads back the same", () => {
    const resume = { packageId: "@appstrate/gmail", name: "Gmail", icon: "lucide:mail" };
    expect(resumedPartOf(resume)).toEqual(RESUMED);
    expect(parseResume(resumedPartOf(resume))).toEqual(resume);
  });

  it("leaves out what the resume does not name", () => {
    expect(resumedPartOf({ packageId: "@a/b" })).toEqual({
      type: "integration_resumed",
      packageId: "@a/b",
    });
  });
});
