// SPDX-License-Identifier: Apache-2.0

/**
 * Barrel-completeness guard for the single-vendor Pi SDK.
 *
 * The "one-file swap" guarantee in docs/architecture/SUPPLY_CHAIN.md assumes each
 * `pi-sdk.ts` barrel re-exports EVERY symbol its consumers import. The ESLint
 * `no-restricted-imports` guard cannot catch a *missing* re-export — that surfaces
 * only as a runtime `undefined` (for values) or a tsc error (for types).
 *
 * This test closes the runtime half: it imports the barrel and asserts the
 * VALUE symbols consumers use are actually reachable at runtime. The
 * `@appstrate/runner-pi` barrel splits that surface: `unsafeSchema` stays a static
 * value export (used synchronously at tool-registration time), while the five
 * heavy `pi-coding-agent` values (`ModelRuntime`, `createAgentSession`,
 * `DefaultResourceLoader`, `SessionManager`, `SettingsManager`)
 * are reachable only through the `loadPiCodingAgentSdk()` dynamic loader that
 * keeps them out of the eager bundle graph. So the test asserts the static
 * `unsafeSchema` + `loadPiCodingAgentSdk` handle exist on the barrel, then drives the
 * loader and asserts every heavy value is defined on the resolved module.
 *
 * Type-only re-exports cannot be checked at runtime (they erase to nothing);
 * they are covered by `tsc` on each barrel's real consumers — e.g. the
 * `apps/cli` barrel is pure type-only (`Api`, `Model`), and
 * `apps/cli/src/commands/run/model.ts` would fail to typecheck if those
 * re-exports went missing. That is why `apps/cli/src/lib/pi-sdk.ts` — the other
 * barrel — has no case here: it has no value export to reach for.
 *
 * Imported via a relative path (not the package name) because the barrel is a
 * package-internal file, not part of the package's `exports` map.
 */

import { describe, it, expect } from "bun:test";

import * as runnerPiBarrel from "../packages/runner-pi/src/pi-sdk.ts";

describe("supply-chain: pi-sdk barrel completeness", () => {
  it("@appstrate/runner-pi barrel exposes its static values and the SDK loader handle", () => {
    const barrel = runnerPiBarrel as Record<string, unknown>;

    expect(
      barrel.unsafeSchema,
      'runner-pi pi-sdk barrel is missing value export "unsafeSchema"',
    ).toBeDefined();
    expect(
      barrel.InMemoryCredentialStore,
      'runner-pi pi-sdk barrel is missing value export "InMemoryCredentialStore"',
    ).toBeDefined();
    expect(
      barrel.loadPiCodingAgentSdk,
      'runner-pi pi-sdk barrel is missing value export "loadPiCodingAgentSdk"',
    ).toBeDefined();
  });

  it("@appstrate/runner-pi loadPiCodingAgentSdk() resolves every heavy value its consumers import", async () => {
    const expectedValues = [
      "ModelRuntime",
      "createAgentSession",
      "DefaultResourceLoader",
      "SessionManager",
      "SettingsManager",
    ] as const;

    const sdk = (await runnerPiBarrel.loadPiCodingAgentSdk()) as Record<string, unknown>;

    for (const name of expectedValues) {
      expect(sdk[name], `runner-pi pi-sdk loader is missing value export "${name}"`).toBeDefined();
    }
  });
});
