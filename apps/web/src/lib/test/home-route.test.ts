// SPDX-License-Identifier: Apache-2.0

/** An organization's home for a role with and without the chat or the Studio. */

import { describe, expect, it } from "bun:test";
import { homeOf } from "../home-route.ts";

describe("homeOf", () => {
  it("opens the chat first wherever it is the reader's, with or without the Studio", () => {
    expect(homeOf({ ready: true, studio: true, chat: true })).toBe("chat");
    expect(homeOf({ ready: true, studio: false, chat: true })).toBe("chat");
  });

  it("waits until the chat is decided, even where the Studio opens", () => {
    expect(homeOf({ ready: false, studio: false, chat: undefined })).toBe("pending");
    expect(homeOf({ ready: true, studio: true, chat: undefined })).toBe("pending");
  });

  it("opens the Studio where the chat is not the reader's and the Studio opens", () => {
    expect(homeOf({ ready: true, studio: true, chat: false })).toBe("studio");
  });

  it("does not refuse before the grants are known", () => {
    expect(homeOf({ ready: false, studio: false, chat: false })).toBe("pending");
  });

  it("refuses a role with neither the Studio nor the chat", () => {
    expect(homeOf({ ready: true, studio: false, chat: false })).toBe("denied");
  });
});
