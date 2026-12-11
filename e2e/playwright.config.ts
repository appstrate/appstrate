// SPDX-License-Identifier: Apache-2.0

import { defineConfig } from "@playwright/test";
import { E2E_BASE_URL, E2E_MODEL_PORT, E2E_MODEL_URL, E2E_PORT } from "./helpers/base-url.ts";

/**
 * The instance's one system model, served by the scripted endpoint below. No
 * `SANDBOX_ADAPTER` is set, so the instance runs agents with no local source
 * in its own process and their model calls are real; they land on
 * `scripted-model.ts`, never on a provider. The id names no real model;
 * `reasoning: true` makes the suite's default model a reasoning one, with the
 * levels `tests/agents/generation-settings` needs.
 * The key is a placeholder the scripted server never checks.
 */
const SYSTEM_PROVIDER_KEYS = JSON.stringify([
  {
    id: "e2e",
    label: "E2E",
    providerId: "openai-compatible",
    baseUrlOverride: `${E2E_MODEL_URL}/v1`,
    apiKey: "e2e-scripted",
    models: [{ modelId: "e2e-scripted", label: "E2E Default", reasoning: true, isDefault: true }],
  },
]);

export default defineConfig({
  testDir: "./tests",
  fullyParallel: false,
  retries: 2,
  timeout: 30_000,
  expect: { timeout: 10_000 },
  reporter: [["list"], ["html", { open: "never" }]],

  use: {
    baseURL: E2E_BASE_URL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },

  projects: [
    {
      name: "api",
      testMatch: /.*\.api\.spec\.ts/,
    },
    {
      name: "ui",
      testMatch: /.*\.ui\.spec\.ts/,
      use: {
        browserName: "chromium",
        viewport: { width: 1280, height: 720 },
      },
    },
  ],

  webServer: [
    {
      command: "bun scripted-model.ts",
      url: `${E2E_MODEL_URL}/health`,
      reuseExistingServer: !!process.env.CI,
      env: { E2E_MODEL_PORT: String(E2E_MODEL_PORT) },
    },
    {
      // No `--hot`: the suite edits no source, and a crash of Bun's hot-reload
      // runtime mid-suite fails every later test (#1710).
      //
      // Server stdout (pino) and stderr both go to `data/e2e/server.log`, which
      // CI uploads on failure; stderr is also `tee`d to Playwright as before.
      // Both append, so lines are not overwritten, but stdout and stderr are not
      // in strict time order. `bash` for `pipefail` (`/bin/sh` is dash in CI),
      // so a startup failure reports the server's exit status, not `tee`'s.
      // In CI only, the server (not the browsers) may dump core on a crash, and it
      // starts without the GitHub Actions runner's `GITHUB_*` / `RUNNER_*`
      // variables, which would fill its unread-keys boot warning (`docs/ENV.md`
      // § Unread keys). Unset in the shell: Playwright spreads `process.env`
      // under `env:`, so that map adds keys and removes none.
      command:
        "bash -o pipefail -c '[ -z \"$CI\" ] || { ulimit -c unlimited; unset ${!GITHUB_@} ${!RUNNER_@}; }; cd .. && mkdir -p data/e2e && : >data/e2e/server.log && bun apps/api/src/index.ts 2>&1 >>data/e2e/server.log | tee -a data/e2e/server.log >&2'",
      url: E2E_BASE_URL,
      // Reuse an already-listening server ONLY in CI.
      //
      // Playwright applies the `env:` map below only when it starts the server
      // ITSELF. Reusing one means the suite runs against whatever that process
      // was configured with — and at the default port that process is the
      // developer's own `bun run dev`, whose `PGLITE_DATA_DIR` /
      // `FS_STORAGE_PATH` are the API defaults `./data/pglite` and
      // `./data/storage`. The suite would then seed its users and orgs straight
      // into the developer's database, and aborting the run mid-flight (killing
      // `bun run dev`) corrupts `data/pglite` with no warning.
      //
      // Defaulting `E2E_PORT` to a dedicated port instead was rejected: it moves
      // the collision without closing the reuse path — a server left over from an
      // aborted run, or a second checkout, is still reused with data directories
      // nobody pinned. Gating on `CI` closes it categorically: locally the suite
      // always boots its own server under the pinned directories, and a busy port
      // fails loudly ("… is already used by another process") naming the fix
      // instead of silently writing to the developer's data.
      //
      // CI (GitHub Actions and every runner this repo uses) sets `CI`, so the CI
      // behaviour is byte-for-byte what it was.
      reuseExistingServer: !!process.env.CI,
      timeout: 120_000,
      // Playwright already spreads `process.env` underneath this map, so only the
      // keys the suite pins are listed. The port-derived values match the API's own
      // defaults at the default port; the data directories are deliberately not
      // the API's defaults (see below).
      env: {
        PORT: String(E2E_PORT),
        APP_URL: E2E_BASE_URL,
        // Empty, not absent: Bun's `.env` load never overrides a set var, so a
        // developer `.env` cannot add an origin. APP_URL alone carries sign-up.
        TRUSTED_ORIGINS: "",
        // The scripted model and tests/models/custom-model.ui.spec.ts's mock are
        // OpenAI-compatible endpoints on 127.0.0.1; the SSRF guard blocks
        // loopback unless the operator trusts it explicitly.
        EGRESS_ALLOW_INTERNAL_HOSTS: "127.0.0.1,localhost",
        // The API defaults both to `./data/{pglite,storage}` — the very
        // directories a developer's `bun run dev` holds open in this checkout.
        // PGlite tolerates a single process per directory: the second one aborts
        // (`RuntimeError: Aborted()`) and the concurrent open can corrupt the
        // first one's catalog. The suite seeds its own users and orgs per test,
        // so it needs no shared state — only its own place to keep it.
        PGLITE_DATA_DIR: "./data/e2e/pglite",
        FS_STORAGE_PATH: "./data/e2e/storage",
        SYSTEM_PROVIDER_KEYS,
      },
    },
  ],
});
