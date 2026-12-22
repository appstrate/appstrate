// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for prepareBundleForPi — materialisation of skill members into the
 * `.pi/skills/` layout from a {@link Bundle}.
 *
 * Strategy: build synthetic spec bundles in-memory, point the helper at
 * a fresh per-test tempdir, and assert FS side-effects.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import {
  buildBundleFromCatalog,
  InMemoryPackageCatalog,
  readBundleResource,
  skillsFromBundle,
} from "@appstrate/afps-runtime/bundle";
import { prepareBundleForPi } from "../src/bundle-extensions.ts";
import { makeBundlePackage, makeTestBundle } from "./helpers.ts";

let workspace: string;

beforeEach(async () => {
  workspace = await fs.mkdtemp(path.join(os.tmpdir(), "runner-pi-test-"));
});

afterEach(async () => {
  await fs.rm(workspace, { recursive: true, force: true });
});

describe("prepareBundleForPi — skills/ install", () => {
  it("copies every skill file under .pi/skills/<packageId>/", async () => {
    const root = makeBundlePackage(
      "@acme/agent",
      "1.0.0",
      "agent",
      {},
      {
        dependencies: { skills: { "@acme/writing": "^1" } },
      },
    );
    const skillPkg = makeBundlePackage("@acme/writing", "1.0.0", "skill", {
      "SKILL.md": "# writing skill",
      "examples.md": "example",
      "deeper/nested/file.md": "nested",
    });
    const bundle = makeTestBundle(root, [skillPkg]);
    await prepareBundleForPi(bundle, { workspaceDir: workspace });

    expect(
      await fs.readFile(
        path.join(workspace, ".pi", "skills", "@acme", "writing", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# writing skill");
    expect(
      await fs.readFile(
        path.join(workspace, ".pi", "skills", "@acme", "writing", "examples.md"),
        "utf8",
      ),
    ).toBe("example");
    expect(
      await fs.readFile(
        path.join(workspace, ".pi", "skills", "@acme", "writing", "deeper", "nested", "file.md"),
        "utf8",
      ),
    ).toBe("nested");
  });

  for (const skills of [
    { "@acme/house": "^1", "@acme/tone": "^2" },
    { "@acme/tone": "^2", "@acme/house": "^1" },
  ]) {
    it(`writes the version the prompt and the URI give, declared as ${Object.keys(skills)}`, async () => {
      const tone = (version: string) =>
        makeBundlePackage("@acme/tone", version, "skill", {
          "SKILL.md": `---\nname: tone\n---\ntone ${version}`,
          [`only-${version}.md`]: "",
        });
      const bundle = await buildBundleFromCatalog(
        makeBundlePackage(
          "@acme/agent",
          "1.0.0",
          "agent",
          { "prompt.md": "Do it." },
          { dependencies: { skills } },
        ),
        new InMemoryPackageCatalog([
          makeBundlePackage(
            "@acme/house",
            "1.0.0",
            "skill",
            { "SKILL.md": "---\nname: house\n---\nhouse" },
            { dependencies: { skills: { "@acme/tone": "^1" } } },
          ),
          tone("1.0.0"),
          tone("2.0.0"),
        ]),
      );
      expect([...bundle.packages.keys()]).toContain("@acme/tone@1.0.0");
      await prepareBundleForPi(bundle, { workspaceDir: workspace });

      const dir = path.join(workspace, ".pi", "skills", "@acme", "tone");
      expect((await fs.readdir(dir)).sort()).toEqual(["SKILL.md", "only-2.0.0.md"]);
      const written = await fs.readFile(path.join(dir, "SKILL.md"), "utf8");
      expect(written).toContain("tone 2.0.0");
      const loaded = skillsFromBundle(bundle).loaded.find((s) => s.packageId === "@acme/tone");
      expect(loaded).toMatchObject({ version: "2.0.0", content: written });
      expect(readBundleResource(bundle, "skill://@acme/tone/SKILL.md")?.text).toBe(written);
    });
  }
});

const exists = (p: string) =>
  fs
    .stat(p)
    .then(() => true)
    .catch(() => false);

/** `makeBundlePackage` types skills/agents; the manifest override makes it an integration. */
function makeIntegration(name: `@${string}/${string}`, files: Record<string, string>) {
  return makeBundlePackage(name, "1.0.0", "skill", files, { type: "integration" });
}

describe("prepareBundleForPi — integrations", () => {
  it("writes no file of an integration: its doc is read by URI", async () => {
    const root = makeBundlePackage("@acme/agent", "1.0.0", "agent");
    const integration = makeIntegration("@acme/gmail", {
      "INTEGRATION.md": "# gmail",
      "docs/labels.md": "labels",
      "server/index.js": "console.log(1)",
    });
    const skill = makeBundlePackage("@acme/writing", "1.0.0", "skill", {
      "SKILL.md": "# w",
      "server/notes.md": "skill notes",
      RECORD: "record",
    });
    await prepareBundleForPi(makeTestBundle(root, [integration, skill]), {
      workspaceDir: workspace,
    });

    expect(await fs.readdir(path.join(workspace, ".pi"))).toEqual(["skills"]);
    const skillDir = path.join(workspace, ".pi", "skills", "@acme", "writing");
    expect(await fs.readFile(path.join(skillDir, "server", "notes.md"), "utf8")).toBe(
      "skill notes",
    );
    expect(await exists(path.join(skillDir, "manifest.json"))).toBe(false);
    expect(await exists(path.join(skillDir, "RECORD"))).toBe(false);
    expect(await exists(path.join(workspace, ".pi", "skills", "@acme", "gmail"))).toBe(false);
  });
});

describe("prepareBundleForPi — workspace contract", () => {
  it("is idempotent and preserves the materialised .pi/ subtree", async () => {
    const root = makeBundlePackage(
      "@acme/agent",
      "1.0.0",
      "agent",
      {},
      {
        dependencies: {
          skills: { "@acme/s": "^1" },
        },
      },
    );
    const skillPkg = makeBundlePackage("@acme/s", "1.0.0", "skill", { "SKILL.md": "# s" });
    const bundle = makeTestBundle(root, [skillPkg]);

    // Calling twice against the same workspace overwrites files in place.
    await prepareBundleForPi(bundle, { workspaceDir: workspace });
    await prepareBundleForPi(bundle, { workspaceDir: workspace });

    const piSkillPath = path.join(workspace, ".pi", "skills", "@acme", "s", "SKILL.md");
    const piSkillExists = await fs
      .stat(piSkillPath)
      .then(() => true)
      .catch(() => false);
    expect(piSkillExists).toBe(true);
  });
});
