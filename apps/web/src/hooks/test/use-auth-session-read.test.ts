// SPDX-License-Identifier: Apache-2.0

/**
 * The profile read `use-auth` hands `readSession`: a read with no answer rejects,
 * so the session's cookies are kept (`session-read.test.ts`).
 */

import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { installThemeEnv } from "../../test/theme-env.ts";

installThemeEnv({ location: { origin: "http://localhost", pathname: "/", search: "" } });

const { sessionReads } = await import("../use-auth.ts");
const { client } = await import("../../api/client.ts");

afterEach(() => {
  mock.restore();
});

describe("the session's profile read", () => {
  it("rejects when the request got no answer", async () => {
    const aborted = new DOMException("The operation was aborted.", "AbortError");
    spyOn(client, "GET").mockRejectedValue(aborted);
    await expect(sessionReads.getProfile()).rejects.toBe(aborted);
  });
});
