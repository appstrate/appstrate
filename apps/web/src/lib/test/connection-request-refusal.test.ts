// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { ApiError } from "../../api/errors";
import { recipientRefusal } from "../connection-request-refusal";

await i18nReady;
await i18n.changeLanguage("fr");

const REFUSED = new ApiError("validation_failed", "Invalid request", 400, [
  {
    field: "recipient_user_ids",
    code: "recipient_cannot_connect",
    message: "u1 cannot connect integrations",
  },
]);

describe("recipientRefusal", () => {
  it("words the refusal the server sends on the recipients field of a validation_failed", () => {
    expect(recipientRefusal(REFUSED)).toBe(i18n.t("common:apiError.recipient_cannot_connect"));
  });

  it("leaves a refusal of another field to the toast", () => {
    const other = new ApiError("validation_failed", "Invalid request", 400, [
      { field: "message", code: "too_big", message: "too long" },
    ]);
    expect(recipientRefusal(other)).toBeUndefined();
  });

  it("leaves any other failure to the toast", () => {
    expect(recipientRefusal(new ApiError("forbidden", "no", 403))).toBeUndefined();
    expect(recipientRefusal(new Error("network"))).toBeUndefined();
    expect(recipientRefusal(null)).toBeUndefined();
  });
});
