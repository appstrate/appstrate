// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { nextAddConfigStep, type AddConfigStep } from "../add-config-steps.ts";
import type { ConnectChoices, ModelConfigInfo } from "../model-configs.ts";
import { providerEntryFixture } from "../../test/model-config-fixtures.ts";

const config = { id: "cfg_1", label: "Anthropic" } as ModelConfigInfo;
const choices: ConnectChoices = [
  { owner: "org", provider: providerEntryFixture("anthropic", "Anthropic") },
];

const service: AddConfigStep = { at: "service" };
const connect: AddConfigStep = { at: "connect", config, choices };
const models: AddConfigStep = { at: "models", config, keyId: null };

describe("nextAddConfigStep", () => {
  it("created with ways to connect goes to connect", () => {
    expect(nextAddConfigStep(service, { kind: "created", config, choices })).toEqual(connect);
  });

  it("created without a way to connect goes to the models", () => {
    expect(nextAddConfigStep(service, { kind: "created", config, choices: [] })).toEqual(models);
  });

  it("a key connection goes to the models asking with that key", () => {
    const next = nextAddConfigStep(connect, {
      kind: "connected",
      connection: { id: "key_1", authMode: "api_key" },
    });
    expect(next).toEqual({ at: "models", config, keyId: "key_1" });
  });

  it("a subscription connection goes to the models without a key", () => {
    const next = nextAddConfigStep(connect, {
      kind: "connected",
      connection: { id: "sub_1", authMode: "oauth2" },
    });
    expect(next).toEqual(models);
  });

  it("skipped goes to the models without a key", () => {
    expect(nextAddConfigStep(connect, { kind: "skipped" })).toEqual(models);
  });

  it("cancelled from connect ends the flow instead of opening the models", () => {
    expect(nextAddConfigStep(connect, { kind: "cancelled" })).toBeNull();
  });

  it("cancelled ends the flow from the service and models steps", () => {
    expect(nextAddConfigStep(service, { kind: "cancelled" })).toBeNull();
    expect(nextAddConfigStep(models, { kind: "cancelled" })).toBeNull();
  });

  it("saved ends the flow from the models step", () => {
    expect(nextAddConfigStep(models, { kind: "saved" })).toBeNull();
  });

  it("an event of another step leaves the step unchanged", () => {
    const made = { id: "k", authMode: "api_key" as const };
    expect(nextAddConfigStep(service, { kind: "saved" })).toBe(service);
    expect(nextAddConfigStep(service, { kind: "skipped" })).toBe(service);
    expect(nextAddConfigStep(service, { kind: "connected", connection: made })).toBe(service);
    expect(nextAddConfigStep(connect, { kind: "saved" })).toBe(connect);
    expect(nextAddConfigStep(connect, { kind: "created", config, choices })).toBe(connect);
    expect(nextAddConfigStep(models, { kind: "skipped" })).toBe(models);
    expect(nextAddConfigStep(models, { kind: "connected", connection: made })).toBe(models);
    expect(nextAddConfigStep(models, { kind: "created", config, choices })).toBe(models);
  });
});
