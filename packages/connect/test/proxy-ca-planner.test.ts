// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { planCaBundle, type CertGenerator } from "../src/proxy-ca-planner.ts";

const FAKE_PEM = (kind: "CERTIFICATE" | "PRIVATE KEY") =>
  `-----BEGIN ${kind}-----\nMIIBkTCCATegAwIB...\n-----END ${kind}-----\n`;

const PEMS = { caCertPem: FAKE_PEM("CERTIFICATE"), caKeyPem: FAKE_PEM("PRIVATE KEY") };
const okGenerator: CertGenerator = async () => PEMS;
const now = () => new Date("2026-05-17T00:00:00Z");

describe("planCaBundle", () => {
  it("returns the generator's PEMs, valid for an hour by default", async () => {
    expect(await planCaBundle({ runId: "run-abc", generator: okGenerator, now })).toEqual({
      pems: PEMS,
      notAfter: "2026-05-17T01:00:00.000Z",
    });
  });

  it("asks the generator for the run and the validity it was given", async () => {
    const requests: unknown[] = [];
    const bundle = await planCaBundle({
      runId: "r1",
      notAfterSeconds: 600,
      generator: async (req) => {
        requests.push(req);
        return PEMS;
      },
      now,
    });
    expect(requests).toEqual([{ runId: "r1", notAfterSeconds: 600 }]);
    expect(bundle.notAfter).toBe("2026-05-17T00:10:00.000Z");
  });

  it("refuses an empty or path-unsafe runId", async () => {
    for (const runId of ["", "../escape", "with space"]) {
      await expect(planCaBundle({ runId, generator: okGenerator })).rejects.toThrow("runId");
    }
  });

  it("refuses a generator returning a malformed or empty PEM", async () => {
    for (const pems of [
      { ...PEMS, caCertPem: "not pem" },
      { ...PEMS, caCertPem: "" },
      { ...PEMS, caKeyPem: FAKE_PEM("CERTIFICATE") },
    ]) {
      await expect(planCaBundle({ runId: "r", generator: async () => pems })).rejects.toThrow(
        /planCaBundle: ca(Cert|Key)Pem is missing/,
      );
    }
  });
});
