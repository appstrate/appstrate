// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  sanitizeReturnTo,
  signedInLoginDestination,
  signedOutHandOff,
  emailWasChanged,
  EMAIL_CHANGE_CALLBACK_URL,
  emailChangeLanding,
} from "../auth-flow";

const at = (pathname: string, search = "", hash = "") => ({ pathname, search, hash });

describe("signedOutHandOff", () => {
  it("is the login page, carrying the address asked for", () => {
    expect(signedOutHandOff(at("/o/acme/s/all/runs", "?status=failed", "#top"), false)).toEqual({
      to: "/login",
      from: "/o/acme/s/all/runs?status=failed#top",
    });
  });

  // A cold load of a pasted link, or a session lost on its own (expiry, the boot resync): the
  // signed-out tree mounts on the address, which sign-in returns to.
  it("carries the address of a cold load or of a session lost on its own", () => {
    expect(signedOutHandOff(at("/o/acme/s/spc_a/agents"), false)).toEqual({
      to: "/login",
      from: "/o/acme/s/spc_a/agents",
    });
  });

  // The next sign-in may be another account, to whom that organization's address is a not-found.
  it("carries nothing when the reader signed out on purpose", () => {
    expect(signedOutHandOff(at("/o/acme/s/all/runs", "?status=failed"), true)).toEqual({
      to: "/login",
    });
  });

  it("carries nothing from the root, which is home anyway", () => {
    expect(signedOutHandOff(at("/"), false)).toEqual({ to: "/login" });
    expect(signedOutHandOff(at("/", "?foo=bar"), false)).toEqual({ to: "/login" });
  });

  it("never carries an address that would leave the origin", () => {
    expect(signedOutHandOff(at("//evil.com/x"), false)).toEqual({ to: "/login" });
    expect(signedOutHandOff(at("/\\evil.com"), false)).toEqual({ to: "/login" });
  });

  it("is the verification screen, error kept, after a failed verification link", () => {
    expect(signedOutHandOff(at("/", "?error=INVALID_TOKEN"), false)).toEqual({
      to: "/verify-email?error=INVALID_TOKEN",
    });
    expect(signedOutHandOff(at("/x", "?error=TOKEN_EXPIRED"), false)).toEqual({
      to: "/verify-email?error=TOKEN_EXPIRED",
    });
  });

  it("is the bare login page after signing out from an email-change landing", () => {
    expect(
      signedOutHandOff(at("/account/general", "?email_change=1&error=TOKEN_EXPIRED"), false),
    ).toEqual({ to: "/login" });
    expect(
      signedOutHandOff(at("/account/general", "?email_change=1&error=email_change_refused"), false),
    ).toEqual({ to: "/login" });
  });
});

// The native form: the session flips while the reader is on `/login`, whose signed-in route sends
// them on. The hosted page (OIDC) reads the same `state.from` in `HostedAuthGate`.
describe("signedInLoginDestination", () => {
  it("is the address the login page was handed", () => {
    expect(signedInLoginDestination({ from: "/o/acme/s/all/runs" })).toBe("/o/acme/s/all/runs");
  });

  it("is home without one, or with one that would leave the origin", () => {
    expect(signedInLoginDestination(null)).toBe("/");
    expect(signedInLoginDestination({ from: 42 })).toBe("/");
    expect(signedInLoginDestination({ from: "https://evil.com" })).toBe("/");
    expect(signedInLoginDestination({ from: "/\\evil.com" })).toBe("/");
  });
});

describe("sanitizeReturnTo", () => {
  it("keeps a same-origin path and refuses the rest", () => {
    expect(sanitizeReturnTo("/activate?code=1")).toBe("/activate?code=1");
    expect(sanitizeReturnTo("//evil.com")).toBeUndefined();
    expect(sanitizeReturnTo("javascript:alert(1)")).toBeUndefined();
    expect(sanitizeReturnTo(null)).toBeUndefined();
  });
});

describe("emailWasChanged", () => {
  it("is true when the session carries the requested address (case and spaces aside)", () => {
    expect(emailWasChanged(" New@Example.com ", "new@example.com")).toBe(true);
  });

  it("is false when the session still carries the old address — the requested one was taken", () => {
    expect(emailWasChanged("taken@example.com", "me@example.com")).toBe(false);
    expect(emailWasChanged("taken@example.com", undefined)).toBe(false);
  });
});

describe("emailChangeLanding", () => {
  const search = new URL(EMAIL_CHANGE_CALLBACK_URL, "http://x").search;

  it("is null on an ordinary visit", () => {
    expect(emailChangeLanding("")).toBe(null);
    expect(emailChangeLanding("?error=INVALID_TOKEN")).toBe(null);
  });

  it("reports an accepted link", () => {
    expect(emailChangeLanding(search)).toBe("accepted");
  });

  it("reports a link that could not be honoured", () => {
    expect(emailChangeLanding(`${search}&error=TOKEN_EXPIRED`)).toBe("failed");
  });

  it("reports a refused address apart from a bad link", () => {
    expect(emailChangeLanding(`${search}&error=email_change_refused`)).toBe("refused");
  });
});
