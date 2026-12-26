// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { getCache } from "../../../src/infra/index.ts";
import { logger } from "../../../src/lib/logger.ts";
import {
  clearQuotaSetAside,
  isSetAside,
  liftQuotaSetAside,
  readQuotaSetAside,
  recordQuotaSetAside,
  type ModelConnectionRef,
} from "../../../src/services/model-providers/quota-set-aside.ts";
import { resolveModelCached } from "../../../src/services/resolved-model-cache.ts";
import type { ResolvedModel } from "../../../src/services/org-models.ts";

const HOUR = 3_600_000;
const start = Date.now();

const at = (hours: number) => setSystemTime(new Date(start + hours * HOUR));
const forHours = (hours: number, scope: "connection" | "model") => ({
  until: start + hours * HOUR,
  scope,
});

/** Whether `act` dropped the resolved models, seen by a resolution stored before it. */
async function dropsResolvedModels(act: () => Promise<void>): Promise<boolean> {
  const org = crypto.randomUUID();
  let loads = 0;
  const resolve = () =>
    resolveModelCached(
      org,
      "m",
      { kind: "payer", payerUserId: null, viaProxy: false },
      async () => {
        loads++;
        return {} as ResolvedModel;
      },
    );
  await resolve();
  await act();
  await resolve();
  return loads === 2;
}

describe("quota set-aside", () => {
  let connection: ModelConnectionRef;
  const setAsideFor = async (model: string, ref = connection) =>
    isSetAside(await readQuotaSetAside(ref), model);

  beforeEach(() => {
    connection = { orgId: crypto.randomUUID(), credentialId: crypto.randomUUID() };
    at(0);
  });

  afterEach(() => {
    setSystemTime();
  });

  it("sets nothing aside before a recording", async () => {
    expect(await readQuotaSetAside(connection)).toEqual({ models: {} });
    expect(await setAsideFor("opus")).toBe(false);
  });

  it("sets one model of one connection aside, others keep serving", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(1, "model"));

    expect(await setAsideFor("opus")).toBe(true);
    expect(await setAsideFor("sonnet")).toBe(false);
    expect(await setAsideFor("opus", { ...connection, credentialId: "other" })).toBe(false);
    expect(await setAsideFor("opus", { ...connection, orgId: "other" })).toBe(false);
  });

  it("sets every model aside when the whole connection is exhausted", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(1, "connection"));

    expect(await setAsideFor("sonnet")).toBe(true);
  });

  it("ends each entry at its own time, whichever was recorded last", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(3, "model"));
    await recordQuotaSetAside(connection, "sonnet", forHours(1, "model"));
    await recordQuotaSetAside(connection, "sonnet", forHours(1, "connection"));

    at(2);
    expect(await readQuotaSetAside(connection)).toEqual({
      models: { opus: start + 3 * HOUR },
    });
    at(3);
    expect(await readQuotaSetAside(connection)).toEqual({ models: {} });
  });

  it("keeps the provider's latest answer for a model", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(5, "model"));
    await recordQuotaSetAside(connection, "opus", forHours(1, "model"));

    at(2);
    expect(await setAsideFor("opus")).toBe(false);
  });

  it("stores nothing for a time already past", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(0, "connection"));

    expect(await readQuotaSetAside(connection)).toEqual({ models: {} });
  });

  it("lifts the connection and the served model on a success, not the other models", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(1, "model"));
    await recordQuotaSetAside(connection, "sonnet", forHours(1, "model"));
    await recordQuotaSetAside(connection, "sonnet", forHours(1, "connection"));

    await liftQuotaSetAside(connection, "sonnet");

    expect(await readQuotaSetAside(connection)).toEqual({
      models: { opus: start + HOUR },
    });
  });

  it("clears every entry of a connection", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(1, "model"));
    await recordQuotaSetAside(connection, "opus", forHours(1, "connection"));

    await clearQuotaSetAside(connection);

    expect(await readQuotaSetAside(connection)).toEqual({ models: {} });
  });

  it("drops the resolved models when a set-aside starts or ends, and only then", async () => {
    const opus = forHours(1, "model");
    expect(await dropsResolvedModels(() => liftQuotaSetAside(connection, "opus"))).toBe(false);
    expect(await dropsResolvedModels(() => clearQuotaSetAside(connection))).toBe(false);

    expect(await dropsResolvedModels(() => recordQuotaSetAside(connection, "opus", opus))).toBe(
      true,
    );
    expect(await dropsResolvedModels(() => liftQuotaSetAside(connection, "sonnet"))).toBe(false);
    expect(await dropsResolvedModels(() => liftQuotaSetAside(connection, "opus"))).toBe(true);

    await recordQuotaSetAside(connection, "opus", opus);
    expect(await dropsResolvedModels(() => clearQuotaSetAside(connection))).toBe(true);
  });

  it("says a set-aside once, and drops the resolved models at every refusal", async () => {
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    const record = (hours: number, scope: "connection" | "model") =>
      dropsResolvedModels(() => recordQuotaSetAside(connection, "opus", forHours(hours, scope)));
    try {
      expect(await record(1, "model")).toBe(true);
      // A model still resolved to this connection was resolved before the set-aside was known here.
      expect(await record(2, "model")).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect((await readQuotaSetAside(connection)).models).toEqual({ opus: start + 2 * HOUR });

      // The other models of the connection stop serving too: that is news.
      expect(await record(1, "connection")).toBe(true);
      expect(await record(3, "connection")).toBe(true);
      expect(await record(4, "model")).toBe(true);
      expect(warn).toHaveBeenCalledTimes(2);
      expect((await readQuotaSetAside(connection)).connection).toBe(start + 3 * HOUR);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    "not json",
    "[]",
    '{"models":{"opus":"later"}}',
    "null",
    // Past the last time a `Date` holds.
    '{"connection":1e300,"models":{}}',
    '{"models":{"opus":8640000000000001}}',
  ])("reads an unparseable value as nothing set aside, and records over it: %s", async (stored) => {
    const cache = await getCache();
    const get = spyOn(cache, "get").mockResolvedValueOnce(stored).mockResolvedValueOnce(stored);
    try {
      expect(await readQuotaSetAside(connection)).toEqual({ models: {} });
      await recordQuotaSetAside(connection, "opus", forHours(1, "model"));
    } finally {
      get.mockRestore();
    }
    expect(await setAsideFor("opus")).toBe(true);
  });

  it("never fails its caller when the cache does, and says so", async () => {
    await recordQuotaSetAside(connection, "opus", forHours(1, "model"));
    const cache = await getCache();
    const down = async () => {
      throw new Error("cache down");
    };
    const get = spyOn(cache, "get").mockImplementation(down);
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    try {
      expect(await setAsideFor("opus")).toBe(false);
      await recordQuotaSetAside(connection, "opus", forHours(1, "model"));
      await liftQuotaSetAside(connection, "opus");
      await clearQuotaSetAside(connection);
      expect(warn).toHaveBeenCalledTimes(4);
    } finally {
      get.mockRestore();
      warn.mockRestore();
    }
  });
});
