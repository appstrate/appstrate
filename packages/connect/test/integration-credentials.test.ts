// SPDX-License-Identifier: Apache-2.0

/** Tests for the payload the platform's credential proxy injects from. */

import { describe, it, expect } from "bun:test";
import {
  buildProxyCredentialsPayload,
  type HttpDeliveryPlan,
} from "../src/integration-credentials.ts";

describe("buildProxyCredentialsPayload", () => {
  it("carries the stored fields as they are, and the plan beside them", () => {
    const fields = { username: "u", password: "p" };
    const plan: HttpDeliveryPlan = {
      in: "header",
      name: "Authorization",
      prefix: "Basic ",
      value: "dTpw",
      allowServerOverride: false,
    };
    const payload = buildProxyCredentialsPayload({
      fields,
      plan,
      authorizedUris: ["https://api.example.com/**"],
    });
    expect(payload).toEqual({
      credentials: fields,
      authorizedUris: ["https://api.example.com/**"],
      allowAllUris: false,
      delivery: plan,
    });
  });
});
