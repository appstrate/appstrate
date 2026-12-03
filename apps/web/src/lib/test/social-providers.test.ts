// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { enabledSocialProviders } from "../social-providers";

describe("enabledSocialProviders", () => {
  it("keeps the providers the instance switched on, in display order", () => {
    const ids = enabledSocialProviders({
      googleAuth: true,
      githubAuth: false,
      microsoftAuth: true,
    }).map((provider) => provider.id);
    expect(ids).toEqual(["google", "microsoft"]);
  });

  it("is empty when no provider is switched on", () => {
    expect(
      enabledSocialProviders({ googleAuth: false, githubAuth: false, microsoftAuth: false }),
    ).toEqual([]);
  });
});
