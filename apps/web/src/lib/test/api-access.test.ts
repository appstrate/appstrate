// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { API_METHODS, type ApiAccess } from "@appstrate/core/api-access";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  apiAccessLevel,
  apiAccessProblem,
  fromApiAccessForm,
  invalidApiAccessIntegration,
  toApiAccessForm,
  withoutUnusedApiAccess,
} from "../api-access.ts";

const roundTrip = (access: ApiAccess | undefined) => fromApiAccessForm(toApiAccessForm(access));
const UNREADABLE: ApiAccess = { methods: [], uris: [] };

describe("API access form", () => {
  it("reads each stored limit as a mode, and writes it back unchanged", () => {
    const cases: [ApiAccess | undefined, string][] = [
      [undefined, "full"],
      [{ methods: ["GET", "HEAD"] }, "readOnly"],
      [{ methods: ["GET"] }, "custom"],
      [{ uris: ["https://a.test/**"] }, "custom"],
      [{ methods: ["GET", "HEAD"], uris: ["https://a.test/**"] }, "custom"],
    ];
    for (const [access, mode] of cases) {
      expect(toApiAccessForm(access).mode).toBe(mode as never);
      expect(roundTrip(access)).toEqual(access);
    }
  });

  it("writes no key for every method, and ignores blank URL rows", () => {
    const form = { mode: "custom", methods: [...API_METHODS], uris: ["  "] } as const;
    expect(fromApiAccessForm({ ...form, methods: [...form.methods], uris: [...form.uris] })).toBe(
      undefined,
    );
    expect(
      fromApiAccessForm({
        mode: "custom",
        methods: [...API_METHODS],
        uris: [" https://a.test/** "],
      }),
    ).toEqual({ uris: ["https://a.test/**"] });
  });

  it("never turns an empty method choice or an unreadable limit into no limit", () => {
    expect(fromApiAccessForm({ mode: "custom", methods: [], uris: [] })).toEqual({ methods: [] });
    expect(toApiAccessForm(UNREADABLE)).toEqual({ mode: "custom", methods: [], uris: [] });
  });

  it("says why a limit cannot be saved", () => {
    expect(apiAccessProblem(undefined)).toBeNull();
    expect(apiAccessProblem({ methods: ["GET"] })).toBeNull();
    expect(apiAccessProblem(UNREADABLE)).toEqual({ kind: "unreadable" });
    expect(apiAccessProblem({ methods: [] })).toEqual({ kind: "noMethod" });
    expect(apiAccessProblem({ uris: ["https://a.test/", "a.test"] })).toEqual({
      kind: "invalidUrl",
      url: "a.test",
    });
    expect(apiAccessProblem({ uris: ["https://a.test/", "https://a.test/"] })).toEqual({
      kind: "repeatedUrl",
    });
  });

  it("grades a limit", () => {
    expect(apiAccessLevel({ methods: ["HEAD"] })).toBe("readOnly");
    expect(apiAccessLevel({ methods: ["GET", "DELETE"] })).toBe("limited");
    expect(apiAccessLevel({ uris: ["https://a.test/**"] })).toBe("limited");
    expect(apiAccessLevel(UNREADABLE)).toBe("unreadable");
  });
});

describe("API access and the tool selection", () => {
  const manifest = {
    auths: { primary: { type: "api_key" } },
    _meta: { "dev.appstrate/api": { auths: { primary: {} } } },
  } as unknown as IntegrationManifest;
  const access: ApiAccess = { methods: ["GET"] };

  it("drops the limit only when the declared api_call is left out", () => {
    const entry = (tools?: string[] | "*") => ({ tools, api_access: access });
    for (const tools of [["api_call"], "*" as const]) {
      const kept = entry(tools);
      expect(withoutUnusedApiAccess(kept, manifest)).toBe(kept);
    }
    for (const tools of [["search"], [], undefined]) {
      expect(withoutUnusedApiAccess(entry(tools), manifest)).not.toHaveProperty("api_access");
    }
    const unknown = entry(["search"]);
    expect(withoutUnusedApiAccess(unknown, { auths: {} } as unknown as IntegrationManifest)).toBe(
      unknown,
    );
  });

  it("names the integration whose stored limit cannot be saved", () => {
    const agent = (limit: unknown) => ({
      dependencies: { integrations: { "@a/b": "^1.0.0" } },
      integrations_configuration: { "@a/b": { _meta: { "dev.appstrate/api": limit } } },
    });
    expect(invalidApiAccessIntegration(agent({ methods: ["GET"] }))).toBeUndefined();
    expect(invalidApiAccessIntegration(agent({ methods: [] }))).toBe("@a/b");
  });
});
