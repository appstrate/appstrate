// SPDX-License-Identifier: Apache-2.0

/**
 * The table's own invariant, asserted as a property over every entry rather
 * than as three pinned strings.
 *
 * Before this file the table had no direct test at all. Coverage was entirely
 * indirect and entirely literal: `pi-chat-model-binding.test.ts` and the CLI's
 * `run-model.test.ts` each pin the three base URLs by hand, and the API's
 * integration suite requests the three mounted paths by hand. Three suites, in
 * three packages, none of which a fourth table entry would reach — so a new
 * shape could ship with its client base and its server mount disagreeing and
 * nothing would notice until a real caller 404'd.
 */

import { describe, expect, it } from "bun:test";
import {
  LLM_PROXY_ROUTES,
  isProxiedApiShape,
  llmProxyClientTarget,
  llmProxyRoutePattern,
  llmProxyUpstreamPath,
  llmProxyUrlPath,
  type ProxiedApiShape,
} from "../src/llm-proxy-routes.ts";

const ORIGIN = "https://api.example.com";
const SHAPES = Object.keys(LLM_PROXY_ROUTES) as ProxiedApiShape[];
const PRESET = "team/fast 100%?#é";
const UPSTREAM = "gemini-4-argon";

const targetOf = (apiShape: string, origin = ORIGIN) =>
  llmProxyClientTarget(origin, { id: PRESET, modelId: UPSTREAM, apiShape });

/** The URL a vendor client configured with `target` calls. */
const clientUrl = (shape: ProxiedApiShape, target: { id: string; baseUrl: string }) =>
  `${target.baseUrl}${LLM_PROXY_ROUTES[shape].sdkPath.replace("{model}", target.id)}`;

describe("llm-proxy route table", () => {
  it("holds at least one shape — an empty table would make every case below vacuous", () => {
    expect(SHAPES.length).toBeGreaterThan(0);
  });

  for (const shape of SHAPES) {
    // THE invariant: what the client is pointed at, plus what the vendor SDK
    // appends, is exactly what the server mounts. Both sides read the same ROW,
    // so no table content can break it: this pins the FUNCTION BODIES against
    // each other, down to each part of the row being spent exactly once.
    it(`${shape}: client base + SDK path === server mount`, () => {
      const target = targetOf(shape)!;
      const mounted = llmProxyUrlPath(shape)
        .replace("{preset}", encodeURIComponent(PRESET))
        .replace("{model}", UPSTREAM);
      expect(clientUrl(shape, target)).toBe(`${ORIGIN}/api/llm-proxy${mounted}`);
      expect(target.id).toBe(LLM_PROXY_ROUTES[shape].modelIn === "url" ? UPSTREAM : PRESET);
    });
  }

  it("routes the OpenAI Responses API with `/v1` in the base, like the OpenAI client", () => {
    expect(targetOf("openai-responses")).toEqual({
      id: PRESET,
      baseUrl: `${ORIGIN}/api/llm-proxy/openai-responses/v1`,
    });
    expect(llmProxyUrlPath("openai-responses")).toBe("/openai-responses/v1/responses");
  });

  it("gives the Appstrate model id its own segment where the URL names the model", () => {
    expect(targetOf("google-generative-ai")).toEqual({
      id: UPSTREAM,
      baseUrl: `${ORIGIN}/api/llm-proxy/google-generative-ai/team%2Ffast%20100%25%3F%23%C3%A9/v1beta`,
    });
    expect(llmProxyRoutePattern("google-generative-ai")).toBe(
      "/google-generative-ai/:preset/v1beta/models/:model{[^/]+:streamGenerateContent}",
    );
    expect(llmProxyUpstreamPath("google-generative-ai", "tuned/$& x")).toBe(
      "/models/tuned%2F%24%26%20x:streamGenerateContent?alt=sse",
    );
    expect(llmProxyRoutePattern("anthropic-messages")).toBe("/anthropic-messages/v1/messages");
    expect(llmProxyUpstreamPath("anthropic-messages", "claude")).toBe("/v1/messages");
  });

  it("refuses a shape the table does not carry", () => {
    expect(isProxiedApiShape("openai-codex-responses")).toBe(false);
    expect(targetOf("openai-codex-responses")).toBeNull();
  });

  it("normalises a trailing slash on the origin", () => {
    // The doc says "no trailing slash" but the function did not enforce it, and
    // only one of the two callers trimmed: the CLI did, chat passed
    // `CHAT_SELF_ORIGIN` — an operator-set value — straight through. A
    // precondition documented in three places and honoured in two is a bug
    // waiting on whoever sets the variable with a slash.
    for (const shape of SHAPES) {
      expect(targetOf(shape, `${ORIGIN}/`)).toEqual(targetOf(shape));
    }
  });
});
