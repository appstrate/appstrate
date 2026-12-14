// SPDX-License-Identifier: Apache-2.0

/**
 * Which requests a session read issues. A visitor on `/login` used to
 * cost a profile request answered 401 and a `POST /api/auth/sign-out`, on every
 * load, for someone who had never signed in.
 */

import { describe, it, expect } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { ApiError } from "../../api/errors.ts";
import { readSession, rememberSignedIn, sessionExpected, sessionUser } from "../session-read.ts";

const USER = { id: "usr_1" };
const PROFILE = { id: "usr_1", language: "fr" };

type Read<T> = T | null | Error;

function reads(session: Read<typeof USER>, profile: Read<typeof PROFILE>) {
  const calls: string[] = [];
  return {
    calls,
    getSession: async () => {
      calls.push("get-session");
      if (session instanceof Error) throw session;
      return session;
    },
    getProfile: async () => {
      calls.push("profile");
      if (profile instanceof Error) throw profile;
      return profile;
    },
    dropCookies: async () => {
      calls.push("sign-out");
    },
  };
}

describe("readSession", () => {
  it("asks a visitor's browser for the session and nothing else", async () => {
    const r = reads(null, null);
    expect(await readSession(false, r)).toBeNull();
    expect(r.calls).toEqual(["get-session"]);
  });

  it("reads the profile once the unexpected session turns out to exist", async () => {
    const r = reads(USER, PROFILE);
    expect(await readSession(false, r)).toEqual({ user: USER, profile: PROFILE });
    expect(r.calls).toEqual(["get-session", "profile"]);
  });

  it("reads an expected session and its profile together", async () => {
    // The session answers only once the profile has been asked for: a
    // sequential read would never get there.
    let profileAsked: () => void = () => {};
    const asked = new Promise<void>((resolve) => (profileAsked = resolve));
    const session = await readSession(true, {
      getSession: () => asked.then(() => USER),
      getProfile: async () => {
        profileAsked();
        return PROFILE;
      },
      dropCookies: async () => {},
    });
    expect(session).toEqual({ user: USER, profile: PROFILE });
  });

  it("drops the cookie that failed to yield an expected session", async () => {
    const r = reads(null, null);
    expect(await readSession(true, r)).toBeNull();
    expect(r.calls).toEqual(["get-session", "profile", "sign-out"]);
  });

  it("drops a session whose profile cannot be loaded, expected or not", async () => {
    for (const expected of [true, false]) {
      const r = reads(USER, null);
      expect(await readSession(expected, r)).toBeNull();
      expect(r.calls).toEqual(["get-session", "profile", "sign-out"]);
    }
  });

  it("drops a session whose profile the server refused", async () => {
    for (const expected of [true, false]) {
      const r = reads(USER, new ApiError("unauthorized", "No session", 401));
      expect(await readSession(expected, r)).toBeNull();
      expect(r.calls).toEqual(["get-session", "profile", "sign-out"]);
    }
  });

  it("keeps the cookies when the profile read proves nothing", async () => {
    // A page left while `/api/profile` was in flight: the request is aborted.
    const provesNothing = [
      new DOMException("The operation was aborted.", "AbortError"),
      new TypeError("Failed to fetch"),
      new ApiError("internal_error", "Boom", 503),
    ];
    for (const expected of [true, false]) {
      for (const failure of provesNothing) {
        const r = reads(USER, failure);
        await expect(readSession(expected, r)).rejects.toBe(failure);
        expect(r.calls).toEqual(["get-session", "profile"]);
      }
    }
  });

  it("drops the cookie that yields no session, whatever the profile read gives", async () => {
    const r = reads(null, new DOMException("The operation was aborted.", "AbortError"));
    expect(await readSession(true, r)).toBeNull();
    expect(r.calls).toEqual(["get-session", "profile", "sign-out"]);
  });

  it("keeps the cookies when an expected session read got no answer", async () => {
    const failure = new TypeError("Failed to fetch");
    const r = reads(failure, PROFILE);
    await expect(readSession(true, r)).rejects.toBe(failure);
    expect(r.calls).toEqual(["get-session", "profile"]);
  });
});

describe("sessionUser", () => {
  it("reads Better Auth's answer: a user, or none", () => {
    expect(sessionUser({ data: { user: USER }, error: null })).toEqual(USER);
    expect(sessionUser({ data: null, error: null })).toBeNull();
  });

  it("throws on a session read that failed, which drops nothing", async () => {
    const result = { data: null, error: { status: 500 } };
    expect(() => sessionUser(result)).toThrow();
    const r = reads(USER, PROFILE);
    await expect(
      readSession(true, { ...r, getSession: async () => sessionUser<typeof USER>(result) }),
    ).rejects.toThrow();
    expect(r.calls).toEqual(["profile"]);
  });
});

describe("the signed-in hint", () => {
  it("expects no session from a browser that never held one", () => {
    installFakeStorage();
    expect(sessionExpected()).toBe(false);
  });

  it("expects one after a sign-in, and none after the session is torn down", () => {
    const storage = installFakeStorage();
    rememberSignedIn(true);
    expect(storage.getItem("appstrate:auth:signedIn")).toBe("1");
    expect(sessionExpected()).toBe(true);
    rememberSignedIn(false);
    expect(storage.getItem("appstrate:auth:signedIn")).toBeNull();
    expect(sessionExpected()).toBe(false);
  });
});
