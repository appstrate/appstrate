// SPDX-License-Identifier: Apache-2.0

/**
 * A run executed locally gets its skills from the platform prompt, as a run on an instance does:
 * a declared skill whole, any other one announced where Pi's `read` tool opens it.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderPlatformPrompt, type Bundle } from "@appstrate/afps-runtime/bundle";
import { prepareBundleForPi } from "@appstrate/runner-pi";
import { cliPromptInputs } from "../src/commands/run.ts";

function member(name: string, manifest: Record<string, unknown>, files: Record<string, string>) {
  const identity = `@acme/${name}@1.0.0`;
  return [
    identity,
    {
      identity,
      manifest: { name: `@acme/${name}`, version: "1.0.0", ...manifest },
      files: new Map(Object.entries(files).map(([p, text]) => [p, new TextEncoder().encode(text)])),
      integrity: "",
    },
  ];
}

const skillMd = (name: string) =>
  `---\nname: ${name}\ndescription: About ${name}.\n---\nBody of ${name}.\n`;

const BUNDLE = {
  bundleFormatVersion: "1.0",
  root: "@acme/agent@1.0.0",
  integrity: "sha256-test",
  packages: new Map([
    member(
      "agent",
      { type: "agent", dependencies: { skills: { "@acme/tone": "^1.0.0" } } },
      { "prompt.md": "Do it." },
    ),
    member("tone", { type: "skill" }, { "SKILL.md": skillMd("tone") }),
    member("glossary", { type: "skill" }, { "SKILL.md": skillMd("glossary") }),
  ] as never),
} as unknown as Bundle;

let workspaceDir: string;
beforeEach(async () => {
  workspaceDir = await mkdtemp(path.join(tmpdir(), "cli-skills-"));
});
afterEach(() => rm(workspaceDir, { recursive: true, force: true }));

describe("local run — skills", () => {
  it("loads the declared skill, announces the other, both at a path of the workspace", async () => {
    await prepareBundleForPi(BUNDLE, { workspaceDir });
    const { systemPrompt } = renderPlatformPrompt(
      cliPromptInputs(BUNDLE, { runId: "run_test", input: {}, memories: [] }, [], new Set()),
    );

    const loaded = /<skill id="@acme\/tone" path="([^"]+)" version="1\.0\.0">/.exec(systemPrompt);
    const announced = /<location>([^<]+)<\/location>/.exec(systemPrompt);
    expect(systemPrompt).toContain("Body of tone.\n</skill>");
    expect(systemPrompt).not.toContain("Body of glossary.");
    for (const [found, name] of [
      [loaded, "tone"],
      [announced, "glossary"],
    ] as const) {
      expect(await readFile(path.resolve(workspaceDir, found![1]!), "utf8")).toBe(skillMd(name));
    }
  });
});
