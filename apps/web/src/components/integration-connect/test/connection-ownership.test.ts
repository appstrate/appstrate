// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the connection ownership helper.
 *
 * `isConnectionOwnedBy` gates every owner-only control on the integration
 * detail page — delete, the share editor, the OAuth renew CTA — against lists
 * that contain connections OTHER members share into the space. A false
 * positive renders a button whose request comes back 403/404; a false negative
 * hides a control from the person who owns the row. Both halves of the check
 * are load-bearing, so they are pinned here rather than left to the component.
 */

import { describe, it, expect } from "bun:test";
import { connectionLockHintKey, isConnectionOwnedBy } from "../connection-ownership";

describe("isConnectionOwnedBy", () => {
  const mine = { owner_type: "user", owner_id: "user_1" } as const;

  it("matches the signed-in user's own connection", () => {
    expect(isConnectionOwnedBy(mine, "user_1")).toBe(true);
  });

  it("rejects another member's connection", () => {
    expect(isConnectionOwnedBy({ owner_type: "user", owner_id: "user_2" }, "user_1")).toBe(false);
  });

  it("rejects an end-user-owned row even when the ids collide", () => {
    // Nothing guarantees an `eu_…` id can never equal a user id, and only the
    // (type, id) pair identifies the owner — matching on the id alone would
    // hand a dashboard user the controls for an end-user's credential.
    expect(isConnectionOwnedBy({ owner_type: "end_user", owner_id: "user_1" }, "user_1")).toBe(
      false,
    );
  });

  it("rejects everything while the session is still loading", () => {
    // `useAuth().user` is undefined on first paint; owning nothing is the safe
    // default — controls appear once the session resolves, rather than
    // flashing enabled for rows that may not be the caller's.
    expect(isConnectionOwnedBy(mine, undefined)).toBe(false);
  });
});

describe("connectionLockHintKey", () => {
  it("names the lock that refuses an unshare or delete, and what unlocks it", () => {
    expect(connectionLockHintKey("admin_pin", "space", true)).toBe(
      "integration.connection.lock.adminPin",
    );
    expect(connectionLockHintKey("org_default", "space", true)).toBe(
      "integration.connection.lock.spaceDefault",
    );
  });

  it("tells anyone who may not change the default connection whom to ask", () => {
    expect(connectionLockHintKey("admin_pin", "space", false)).toBe(
      "integration.connection.lock.adminPinAsk",
    );
    expect(connectionLockHintKey("org_default", "space", false)).toBe(
      "integration.connection.lock.spaceDefaultAsk",
    );
  });

  it("says a lock the organization imposes is the organization's", () => {
    expect(connectionLockHintKey("admin_pin", "organization", true)).toBe(
      "integration.connection.lock.orgPin",
    );
    expect(connectionLockHintKey("org_default", "organization", true)).toBe(
      "integration.connection.lock.orgDefault",
    );
    expect(connectionLockHintKey("admin_pin", "organization", false)).toBe(
      "integration.connection.lock.orgPinAsk",
    );
    expect(connectionLockHintKey("org_default", "organization", false)).toBe(
      "integration.connection.lock.orgDefaultAsk",
    );
  });

  it("reads a lock of unknown level as the space's", () => {
    expect(connectionLockHintKey("org_default", undefined, true)).toBe(
      "integration.connection.lock.spaceDefault",
    );
  });

  it("is null for an unlocked connection", () => {
    expect(connectionLockHintKey(null, null, true)).toBeNull();
    expect(connectionLockHintKey(undefined, undefined, false)).toBeNull();
  });
});
