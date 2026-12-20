// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeAll, describe, it, expect } from "bun:test";
import {
  assertOauthRunNotAliased,
  resolveCredentialDelivery,
  OauthAliasedModelUnsupportedError,
  OauthProviderMissingCredentialError,
  inferenceRouteOf,
} from "../../../src/services/run-launcher/subscription-run-policy.ts";
import type { ModelProviderDefinition } from "@appstrate/core/module";
import {
  registerModelProvider,
  resetModelProviders,
} from "../../../src/services/model-providers/registry.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";

function fakeProvider(
  id: string,
  overrides: Partial<ModelProviderDefinition> = {},
): ModelProviderDefinition {
  return {
    providerId: id,
    displayName: id,
    iconUrl: id,
    apiShape: "openai-completions",
    defaultBaseUrl: "https://api.example.com",
    baseUrlOverridable: false,
    authMode: "api_key",
    featuredModels: [],
    ...overrides,
  };
}

describe("assertOauthRunNotAliased", () => {
  it("rejects an aliased model on an oauth credential", () => {
    expect(() =>
      assertOauthRunNotAliased({
        isOauthCredential: true,
        aliased: true,
        providerId: "claude-code",
      }),
    ).toThrow(OauthAliasedModelUnsupportedError);
  });

  it("allows an un-aliased oauth model and any api_key alias", () => {
    expect(() =>
      assertOauthRunNotAliased({
        isOauthCredential: true,
        aliased: false,
        providerId: "claude-code",
      }),
    ).not.toThrow();
    expect(() =>
      assertOauthRunNotAliased({ isOauthCredential: false, aliased: true, providerId: "openai" }),
    ).not.toThrow();
  });
});

describe("resolveCredentialDelivery (oauth-class classification)", () => {
  // Seed the model-provider registry so the oauth-class flag (authMode:
  // "oauth2") resolves off the same registration the launcher reads.
  beforeAll(() => {
    resetModelProviders();
    registerModelProvider(
      fakeProvider("claude-code", { authMode: "oauth2", modelDiscovery: { mode: "static" } }),
    );
    registerModelProvider(
      fakeProvider("codex", { authMode: "oauth2", modelDiscovery: { mode: "static" } }),
    );
    registerModelProvider(fakeProvider("openai", { authMode: "api_key" }));
  });
  afterAll(() => {
    seedTestModelProviders();
  });

  it("routes an oauth subscription credential to the sidecar, carrying the credential id", () => {
    expect(
      resolveCredentialDelivery({ providerId: "claude-code", credentialId: "cred_1" }),
    ).toEqual({ route: "sidecar", credentialId: "cred_1" });
    expect(resolveCredentialDelivery({ providerId: "codex", credentialId: "cred_2" })).toEqual({
      route: "sidecar",
      credentialId: "cred_2",
    });
  });

  it("routes an api-key provider to the proxy, credential id or not", () => {
    expect(resolveCredentialDelivery({ providerId: "openai", credentialId: "cred_3" })).toEqual({
      route: "proxy",
    });
    expect(resolveCredentialDelivery({ providerId: "openai", credentialId: null })).toEqual({
      route: "proxy",
    });
  });

  it("routes an oauth subscription to the sidecar and an api-key provider to the proxy", () => {
    expect(inferenceRouteOf({ providerId: "claude-code" })).toBe("sidecar");
    expect(inferenceRouteOf({ providerId: "codex" })).toBe("sidecar");
    expect(inferenceRouteOf({ providerId: "openai" })).toBe("proxy");
  });

  it("throws rather than downgrading an oauth provider that resolved no credential id", () => {
    // Classification is by `authMode` FIRST. Treating a missing credential id
    // as "not oauth-class" would run a subscription bearer down the static-key
    // path, which cannot refresh it. The invalid configuration must fail the run.
    expect(() =>
      resolveCredentialDelivery({ providerId: "claude-code", credentialId: null }),
    ).toThrow(OauthProviderMissingCredentialError);
  });
});
