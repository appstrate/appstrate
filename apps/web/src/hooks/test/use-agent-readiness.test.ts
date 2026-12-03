// SPDX-License-Identifier: Apache-2.0

/**
 * The model half of the run-button gate. `resolvesToUsableModel` has to mirror
 * the server cascade in `resolveModel` (agent pin → org default): a green Run
 * button that ends in an inference error, or a greyed one for a run the server
 * would have happily resolved, are both wrong.
 */

import { describe, it, expect } from "bun:test";
import type { AgentDetail } from "@appstrate/shared-types";
import agentsFr from "../../locales/fr/agents.json";
import agentsEn from "../../locales/en/agents.json";
import {
  AGENT_RUN_BLOCKERS,
  agentLaunchRefusal,
  agentModelBlocker,
  agentRunBlocker,
  resolvesToUsableModel,
} from "../use-agent-readiness";
import { isModelPinUnavailable } from "../../lib/model-selectability";
import { effectiveModelPick } from "../../lib/org-package-settings";
import { orgModelFixture as model } from "../../test/org-model-fixture";

const DEFAULT_OK = model({ id: "m_default", is_default: true });

describe("resolvesToUsableModel", () => {
  it("accepts a usable pin", () => {
    expect(resolvesToUsableModel([model({ id: "m_pin" })], "m_pin")).toBe(true);
  });

  it("accepts a usable org default with no pin", () => {
    expect(resolvesToUsableModel([DEFAULT_OK], null)).toBe(true);
  });

  it("falls back to the org default when the pin is dead", () => {
    // `resolveModel` step 1 returns null for a dead pin and drops to step 2.
    const pin = model({ id: "m_pin", needs_reconnection: true });
    expect(resolvesToUsableModel([pin, DEFAULT_OK], "m_pin")).toBe(true);
  });

  it("falls back to the org default when the pin is not listed at all", () => {
    expect(resolvesToUsableModel([DEFAULT_OK], "m_deleted")).toBe(true);
  });

  it("rejects a dead pin with a dead default — nothing left to resolve", () => {
    const pin = model({ id: "m_pin", needs_reconnection: true });
    const dead = model({ id: "m_default", is_default: true, needs_reconnection: true });
    expect(resolvesToUsableModel([pin, dead], "m_pin")).toBe(false);
  });

  it("rejects a disabled org default", () => {
    expect(resolvesToUsableModel([model({ is_default: true, enabled: false })], null)).toBe(false);
  });

  it("rejects a catalog with no default at all", () => {
    expect(resolvesToUsableModel([model({ id: "m_other" })], null)).toBe(false);
  });

  it("rejects an empty catalog", () => {
    expect(resolvesToUsableModel([], "m_pin")).toBe(false);
  });
});

/** A launchable agent as a full read (`agents:read`) sees it. */
function agent(over: Partial<AgentDetail> = {}): AgentDetail {
  return {
    id: "@acme/worker",
    icon: null,
    color: null,
    source: "local",
    dependencies: { skills: [], integrations: [] },
    input: {
      schema: { type: "object", properties: {} },
      values: {},
      locked_fields: [],
      own: { values: {}, locked_fields: [] },
      organization: { values: {}, locked_fields: [] },
    },
    running_runs: 0,
    last_run: null,
    prompt: "Do the thing.",
    manifest: { name: "@acme/worker" },
    scope: "@acme",
    version: "1.0.0",
    definition: "published",
    home_space_id: "spc_1",
    home_writable: false,
    home_deletable: false,
    home_shareable: false,
    effective_timeout_seconds: 300,
    active: true,
    space_ids: ["spc_1"],
    read_space_ids: ["spc_1"],
    ...over,
  };
}

describe("agentRunBlocker", () => {
  it("lets a ready agent run", () => {
    expect(agentRunBlocker(agent(), agentModelBlocker([DEFAULT_OK], null))).toBeNull();
  });

  it("does not call a prompt empty when the read withholds it", () => {
    // `agents:run` without `agents:read`: the summary carries no prompt, no manifest.
    const summary = agent({ prompt: undefined, manifest: undefined });
    expect(agentRunBlocker(summary, agentModelBlocker([DEFAULT_OK], null))).toBeNull();
  });

  it("blocks an empty prompt the caller can read", () => {
    expect(agentRunBlocker(agent({ prompt: "  " }), agentModelBlocker([DEFAULT_OK], null))).toBe(
      "detail.titleEmptyPrompt",
    );
  });

  it("blocks a never-published agent for a reader who cannot run its draft", () => {
    const unpublished = agent({ definition: "draft", home_writable: false });
    expect(agentRunBlocker(unpublished, agentModelBlocker([DEFAULT_OK], null))).toBe(
      "detail.titleNeverPublished",
    );
    expect(
      agentRunBlocker({ ...unpublished, active: false }, agentModelBlocker([DEFAULT_OK], null)),
    ).toBe("detail.titleNotActive");
  });

  it("keeps the model verdict readable behind an earlier blocker", () => {
    // The buttons say "empty prompt"; the page alert still has to say "no model".
    expect(agentRunBlocker(agent({ prompt: "" }), agentModelBlocker([], null))).toBe(
      "detail.titleEmptyPrompt",
    );
    expect(agentModelBlocker([], null)).toBe("detail.titleModel");
    expect(agentModelBlocker([DEFAULT_OK], null)).toBeNull();
  });

  it("names the activation first, as the run gate does", () => {
    expect(agentRunBlocker(agent({ active: false, prompt: "" }), agentModelBlocker([], null))).toBe(
      "detail.titleNotActive",
    );
  });

  it("tells a missing default from no model at all", () => {
    expect(agentRunBlocker(agent(), agentModelBlocker([], null))).toBe("detail.titleModel");
    expect(agentRunBlocker(agent(), agentModelBlocker([model({ id: "m_other" })], null))).toBe(
      "detail.titleNoDefaultModel",
    );
  });

  it("does not block a space with no pick of its own when the organization picks for the agent, with no org-wide default", () => {
    const pick = effectiveModelPick({
      modelId: null,
      generation: null,
      organization: { modelId: "m_org", generation: null },
    }).modelId;
    expect(agentModelBlocker([model({ id: "m_org" })], pick)).toBeNull();
    // CONTROL: the space's own pick alone, as read before, finds nothing to run.
    expect(agentModelBlocker([model({ id: "m_org" })], null)).toBe("detail.titleNoDefaultModel");
  });

  it("stays optimistic while the model catalog loads", () => {
    expect(agentRunBlocker(agent(), agentModelBlocker(undefined, null))).toBeNull();
  });
});

describe('agentLaunchRefusal — the gate of "run with options"', () => {
  it("refuses what no option cures, activation first", () => {
    const unpublished = agent({ definition: "draft", home_writable: false });
    expect(agentLaunchRefusal(agent({ active: false }))).toBe("detail.titleNotActive");
    expect(agentLaunchRefusal(unpublished)).toBe("detail.titleNeverPublished");
    expect(agentLaunchRefusal({ ...unpublished, active: false })).toBe("detail.titleNotActive");
  });

  it("stays open for what the options modal can still change", () => {
    // No usable default (a model override cures it) and an empty draft prompt
    // (another version may not be): a plain run is blocked, this launch is not.
    const curable = agent({ prompt: "" });
    expect(agentRunBlocker(curable, agentModelBlocker([], null))).toBe("detail.titleEmptyPrompt");
    expect(agentRunBlocker(agent(), agentModelBlocker([model({ id: "m_other" })], null))).toBe(
      "detail.titleNoDefaultModel",
    );
    expect(agentLaunchRefusal(curable)).toBeNull();
    expect(agentLaunchRefusal(agent())).toBeNull();
  });
});

describe("isModelPinUnavailable", () => {
  it("is false without a pin, and for a pin that can serve", () => {
    expect(isModelPinUnavailable([DEFAULT_OK], null)).toBe(false);
    expect(isModelPinUnavailable([model({ id: "m_pin" })], "m_pin")).toBe(false);
  });

  it("is true for a pin that is gone, switched off, or on a dead credential", () => {
    expect(isModelPinUnavailable([DEFAULT_OK], "m_deleted")).toBe(true);
    expect(isModelPinUnavailable([model({ id: "m_pin", enabled: false })], "m_pin")).toBe(true);
    expect(isModelPinUnavailable([model({ id: "m_pin", needs_reconnection: true })], "m_pin")).toBe(
      true,
    );
  });
});

describe("AGENT_RUN_BLOCKERS", () => {
  it("names a sentence in both locales for every blocker the run button renders", () => {
    for (const locale of [agentsFr, agentsEn] as Record<string, string>[]) {
      for (const key of AGENT_RUN_BLOCKERS) expect(locale[key]).toBeString();
    }
  });
});

describe("the verdict in « Tous les espaces » (`spanning`)", () => {
  // The page reads the agent in a working space it does not name; the run's space is chosen at
  // launch. Only what holds in every space blocks.
  const spanning = { spanning: true };

  it("ignores the hidden space's switch and skills", () => {
    const off = agent({ active: false });
    expect(agentLaunchRefusal(off, spanning)).toBeNull();
    const missingSkill = agent({
      manifest: { name: "@acme/worker", dependencies: { skills: { "@acme/skill": "^1.0.0" } } },
    });
    expect(agentRunBlocker(missingSkill, agentModelBlocker([DEFAULT_OK], null))).toBe(
      "detail.titleMissingSkill",
    );
    expect(agentRunBlocker(missingSkill, agentModelBlocker([DEFAULT_OK], null), spanning)).toBe(
      null,
    );
    expect(agentRunBlocker(off, agentModelBlocker([DEFAULT_OK], null), spanning)).toBeNull();
  });

  it("still blocks what no space cures: the reader's publication and the prompt", () => {
    const unpublished = agent({ definition: "draft", home_writable: false, active: false });
    expect(agentLaunchRefusal(unpublished, spanning)).toBe("detail.titleNeverPublished");
    expect(agentRunBlocker(agent({ prompt: "" }), null, spanning)).toBe("detail.titleEmptyPrompt");
  });
});
