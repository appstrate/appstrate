// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { connectionRequestBody } from "../connection-request-body";

const PACKAGE_ID = "@acme/gmail";
const VALUES = {
  authKey: "google",
  scopeSetId: "11111111-1111-4111-8111-111111111111",
  recipientIds: ["u1", "u2"],
  message: "",
};

describe("connectionRequestBody", () => {
  it("names the integration, the auth, the set and the recipients; an empty message is left out", () => {
    expect(connectionRequestBody(PACKAGE_ID, VALUES)).toEqual({
      integration_package_id: "@acme/gmail",
      auth_key: "google",
      scope_set_id: "11111111-1111-4111-8111-111111111111",
      recipient_user_ids: ["u1", "u2"],
    });
  });

  it("leaves out a message of spaces alone", () => {
    expect("message" in connectionRequestBody(PACKAGE_ID, { ...VALUES, message: "  \n " })).toBe(
      false,
    );
  });

  it("sends the trimmed message", () => {
    expect(connectionRequestBody(PACKAGE_ID, { ...VALUES, message: "  Merci !  " }).message).toBe(
      "Merci !",
    );
  });
});
