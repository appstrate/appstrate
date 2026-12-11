// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for the credential broker split (credential-split.ts): the
 * pure function that moves KNOWN-SECRET keys of the sidecar env off the
 * config drive and into the MMDS payload. A known secret NEVER falls back
 * onto the drive — oversized payloads are the engine's job (raise the VMM
 * store limits, fail-closed beyond the ceiling), not this function's.
 */

import { describe, it, expect } from "bun:test";
import {
  mmdsPayloadBytes,
  splitCredentials,
  MMDS_STORE_LIMIT_BYTES,
  SIDECAR_SECRET_KEYS,
} from "../../credential-split.ts";

describe("splitCredentials — secret routing", () => {
  it("moves every known-secret key to MMDS and leaves non-secret keys on the drive", () => {
    const sidecarEnv = {
      RUN_TOKEN: "tok",
      SIDECAR_AUTH_TOKEN: "bearer",
      CONNECT_LOGIN_JSON: "{}",
      CONNECT_RESULT_KEY: "aes",
      INTEGRATIONS_TO_SPAWN_JSON: "[]",
      PROXY_URL: "http://user:pass@proxy.example:8080",
      PLATFORM_API_URL: "http://10.0.0.1:3000", // non-secret
      PORT: "8080", // non-secret
    };

    const split = splitCredentials(sidecarEnv);

    for (const key of SIDECAR_SECRET_KEYS) {
      expect(split.mmdsPayload.sidecar_env[key]).toBe(sidecarEnv[key as keyof typeof sidecarEnv]);
      expect(split.driveSidecarEnv[key]).toBeUndefined();
    }
    expect(split.driveSidecarEnv.PLATFORM_API_URL).toBe("http://10.0.0.1:3000");
    expect(split.driveSidecarEnv.PORT).toBe("8080");
    expect(split.mmdsPayload.sidecar_env.PLATFORM_API_URL).toBeUndefined();
    expect(Object.keys(split.mmdsPayload)).toEqual(["sidecar_env"]);
  });

  it("brokers PROXY_URL (it can embed user:pass credentials)", () => {
    const split = splitCredentials({ PROXY_URL: "http://u:p@h:1" });
    expect(split.driveSidecarEnv.PROXY_URL).toBeUndefined();
    expect(split.mmdsPayload.sidecar_env.PROXY_URL).toBe("http://u:p@h:1");
  });

  it("does not mutate the input map", () => {
    const sidecarEnv = { RUN_TOKEN: "tok", KEEP: "1" };
    splitCredentials(sidecarEnv);
    expect(sidecarEnv).toEqual({ RUN_TOKEN: "tok", KEEP: "1" });
  });

  it("handles an empty map — empty payload, empty drive", () => {
    const split = splitCredentials({});
    expect(split.mmdsPayload).toEqual({ sidecar_env: {} });
    expect(split.driveSidecarEnv).toEqual({});
  });
});

describe("splitCredentials — no spill, ever", () => {
  it("keeps an oversized secret in MMDS instead of degrading it to the drive", () => {
    // Larger than Firecracker's default store — the engine raises the VMM
    // limits (or fail-closes); the split NEVER moves the secret back onto
    // the drive.
    const huge = "x".repeat(MMDS_STORE_LIMIT_BYTES + 10_000);
    const split = splitCredentials({
      INTEGRATIONS_TO_SPAWN_JSON: huge,
      RUN_TOKEN: "tok",
      PLATFORM_API_URL: "http://p",
    });
    expect(split.driveSidecarEnv.INTEGRATIONS_TO_SPAWN_JSON).toBeUndefined();
    expect(split.mmdsPayload.sidecar_env.INTEGRATIONS_TO_SPAWN_JSON).toBe(huge);
    expect(split.mmdsPayload.sidecar_env.RUN_TOKEN).toBe("tok");
    expect(split.driveSidecarEnv.PLATFORM_API_URL).toBe("http://p");
    expect(mmdsPayloadBytes(split.mmdsPayload)).toBeGreaterThan(MMDS_STORE_LIMIT_BYTES);
  });

  it("mmdsPayloadBytes measures the exact serialized PUT body", () => {
    const payload = { sidecar_env: { A: "é" } };
    expect(mmdsPayloadBytes(payload)).toBe(Buffer.byteLength(JSON.stringify(payload)));
  });
});
