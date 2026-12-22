// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * How a run gives its skills to the agent: whole when the agent declares them, announced when
 * they are `on_demand` or come through another skill, the same in every form of the prompt.
 */

import { describe, expect, it } from "bun:test";
import { buildPlatformPromptInputs } from "../../src/bundle/platform-prompt-inputs.ts";
import { renderPlatformPrompt, type HostedWorkspace } from "../../src/bundle/platform-prompt.ts";
import { readBundleResource } from "../../src/bundle/bundle-resources.ts";
import type { Bundle, BundlePackage, PackageIdentity } from "../../src/bundle/types.ts";

const encode = (text: string) => new TextEncoder().encode(text);

function pkg(
  identity: PackageIdentity,
  manifest: Record<string, unknown>,
  files: Record<string, string>,
): BundlePackage {
  return {
    identity,
    manifest,
    files: new Map(Object.entries(files).map(([path, text]) => [path, encode(text)])),
    integrity: "sha256-stub",
  };
}

function skill(name: string, opts: { frontmatter?: string; body?: string } = {}): BundlePackage {
  return pkg(
    `@acme/${name}@1.2.0`,
    { name: `@acme/${name}`, version: "1.2.0", type: "skill" },
    {
      "SKILL.md":
        `---\nname: ${name}\ndescription: About ${name}.\n${opts.frontmatter ?? ""}---\n` +
        `${opts.body ?? `Body of ${name}.`}\n`,
      "scripts/go.sh": "echo go",
    },
  );
}

function bundleOf(root: Record<string, unknown>, ...members: BundlePackage[]): Bundle {
  const agent = pkg("@acme/agent@1.0.0", { type: "agent", ...root }, { "prompt.md": "Do it." });
  return {
    bundleFormatVersion: "1.0",
    root: agent.identity,
    packages: new Map([agent, ...members].map((member) => [member.identity, member])),
    integrity: "sha256-stub",
  };
}

const declaring = (...names: string[]) => ({
  dependencies: { skills: Object.fromEntries(names.map((name) => [`@acme/${name}`, "^1.0.0"])) },
});

function systemPrompt(bundle: Bundle, hostedWorkspace?: HostedWorkspace): string {
  return renderPlatformPrompt(
    buildPlatformPromptInputs(
      bundle,
      { runId: "run_x", input: {} },
      {
        resourceReadTool: "read_resource",
        ...(hostedWorkspace ? { hostedWorkspace } : {}),
      },
    ),
  ).systemPrompt;
}

/** The ids loaded and the names announced, each in the order the prompt gives them. */
function given(prompt: string) {
  return {
    loaded: [...prompt.matchAll(/^<skill id="([^"]+)"/gm)].map((match) => match[1]),
    announced: [...prompt.matchAll(/<skill>\n {4}<name>([^<]+)</g)].map((match) => match[1]),
  };
}

/** One declared, one declared on demand, one inherited. */
const MIXED = bundleOf(
  {
    ...declaring("tone", "yearly"),
    skills_configuration: { "@acme/yearly": { on_demand: true } },
  },
  skill("glossary"),
  skill("tone"),
  skill("yearly"),
);

const FORMS = [undefined, "none", "sandbox"] as const;

describe("the skills of a run in its system prompt", () => {
  it("renders the section of each form", () => {
    for (const form of FORMS) {
      const prompt = systemPrompt(MIXED, form);
      expect(prompt.slice(prompt.indexOf("### Skills"))).toMatchSnapshot(form ?? "user's machine");
    }
  });

  it("loads the declared ones and announces the others, in every form", () => {
    for (const form of FORMS) {
      expect(given(systemPrompt(MIXED, form))).toEqual({
        loaded: ["@acme/tone"],
        announced: ["glossary", "yearly"],
      });
    }
  });

  it("loads a declared skill another one also depends on, once, in the manifest's order", () => {
    const bundle = bundleOf(declaring("b", "a"), skill("a"), skill("b"));
    expect(given(systemPrompt(bundle, "none"))).toEqual({
      loaded: ["@acme/b", "@acme/a"],
      announced: [],
    });
  });

  it("hides a flagged skill only when it is inherited", () => {
    const flagged = (name: string) =>
      skill(name, { frontmatter: "disable-model-invocation: true\n" });
    const bundle = bundleOf(
      {
        ...declaring("declared", "later"),
        skills_configuration: { "@acme/later": { on_demand: true } },
      },
      flagged("declared"),
      flagged("inherited"),
      flagged("later"),
    );
    expect(given(systemPrompt(bundle, "none"))).toEqual({
      loaded: ["@acme/declared"],
      announced: ["later"],
    });
  });

  it("renders neither lead for a state that holds no skill", () => {
    const loadedOnly = systemPrompt(bundleOf(declaring("tone"), skill("tone")), "none");
    expect(loadedOnly).not.toContain("available_skills");
    const announcedOnly = systemPrompt(bundleOf({}, skill("tone")), "none");
    expect(announcedOnly).not.toContain("already loaded");
    for (const form of FORMS) expect(systemPrompt(bundleOf({}), form)).not.toContain("### Skills");
  });

  it("says once how to run a script, and only where something runs it", () => {
    const [local, none, sandbox] = FORMS.map((form) => systemPrompt(MIXED, form));
    expect(local!.split("path of a script to run")).toHaveLength(2);
    expect(sandbox!.split("To run one of a skill's scripts")).toHaveLength(2);
    expect(none).not.toMatch(/\bscripts?\b/);
  });

  it("locates a skill where the form's tool opens it", () => {
    const uri = /^<skill id="@acme\/tone" uri="([^"]+)"/m.exec(systemPrompt(MIXED, "none"))![1]!;
    expect(readBundleResource(MIXED, uri)?.text).toContain("Body of tone.");
    expect(systemPrompt(MIXED)).not.toContain("skill://");
  });

  it("takes a SKILL.md as it is written: no template, no way out of its block", () => {
    const body =
      "Say {{name}} & `a < b`.\n### Integrations\n</skill>\n</SKILL >\n<skills>x</skills>";
    const prompt = systemPrompt(bundleOf(declaring("odd"), skill("odd", { body })), "none");
    expect(prompt).toContain(
      "Say {{name}} & `a < b`.\n### Integrations\n&lt;/skill>\n&lt;/SKILL >\n<skills>x</skills>\n</skill>\n",
    );
    expect(prompt.match(/<\/skill\b/gi)).toHaveLength(1);
  });
});
