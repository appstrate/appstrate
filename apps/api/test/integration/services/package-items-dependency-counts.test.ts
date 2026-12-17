// SPDX-License-Identifier: Apache-2.0

/**
 * The dependency-graph reads of `services/package-items/crud.ts`.
 *
 * `used_by_agents` (list) counts the distinct AGENTS declaring a package, whichever dependency map
 * names it, never itself. `dependents` (detail) and the deletion pre-check name every package
 * declaring it, with its type: a skill another package declares stays undeletable even when no
 * agent uses it.
 * Both are SQL aggregates; these tests pin tenant scoping, ephemeral exclusion, self-reference and
 * multi-map declarations.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import {
  listOrgItems,
  getOrgItem,
  deleteOrgItem,
} from "../../../src/services/package-items/crud.ts";
import { CONFIG_BY_TYPE } from "../../../src/services/package-items/config.ts";

function agentManifest(id: string, dependencies: Record<string, unknown>) {
  return {
    name: id,
    version: "0.1.0",
    type: "agent",
    description: "Test agent",
    dependencies,
  };
}

describe("package-items dependency counts", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "depcount" });
  });

  describe("used_by_agents (listOrgItems)", () => {
    beforeEach(async () => {
      // Three skills: one used twice, one used once, one unused.
      for (const name of ["shared-skill", "solo-skill", "unused-skill"]) {
        await seedPackage({
          id: `@depcount/${name}`,
          homeSpaceId: ctx.defaultSpaceId,
          orgId: ctx.orgId,
          type: "skill",
          createdBy: ctx.user.id,
        });
        await seedSpacePackage(ctx.defaultSpaceId, `@depcount/${name}`);
      }

      await seedPackage({
        id: "@depcount/agent-a",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: agentManifest("@depcount/agent-a", {
          skills: { "@depcount/shared-skill": "^0.1.0", "@depcount/solo-skill": "^0.1.0" },
        }),
      });
      await seedPackage({
        id: "@depcount/agent-b",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: agentManifest("@depcount/agent-b", {
          skills: { "@depcount/shared-skill": "^0.1.0" },
        }),
      });
    });

    it("counts each agent declaring the package", async () => {
      const items = await listOrgItems(ctx.orgId, CONFIG_BY_TYPE.skill, [ctx.defaultSpaceId]);
      expect(items.length).toBe(3);
      const byId = new Map(items.map((i) => [i.id, i.used_by_agents]));
      expect(byId.get("@depcount/shared-skill")).toBe(2);
      expect(byId.get("@depcount/solo-skill")).toBe(1);
      expect(byId.get("@depcount/unused-skill")).toBe(0);
    });

    it("counts no package but an agent, while any declaring package still blocks the deletion", async () => {
      await seedPackage({
        id: "@depcount/wrapper-skill",
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        type: "skill",
        createdBy: ctx.user.id,
        draftManifest: agentManifest("@depcount/wrapper-skill", {
          skills: { "@depcount/unused-skill": "^0.1.0" },
        }),
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@depcount/wrapper-skill");

      const items = await listOrgItems(ctx.orgId, CONFIG_BY_TYPE.skill, [ctx.defaultSpaceId]);
      expect(items.find((i) => i.id === "@depcount/unused-skill")?.used_by_agents).toBe(0);
      const blocked = await deleteOrgItem(
        ctx.orgId,
        "@depcount/unused-skill",
        CONFIG_BY_TYPE.skill,
      );
      expect(blocked.ok).toBe(false);
      expect(blocked.dependents?.map((d) => d.id)).toEqual(["@depcount/wrapper-skill"]);
    });

    it("ignores ephemeral shadow packages and other orgs' manifests", async () => {
      await seedPackage({
        id: "@inline/shadow-run",
        orgId: ctx.orgId,
        ephemeral: true,
        createdBy: ctx.user.id,
        draftManifest: agentManifest("@inline/shadow-run", {
          skills: { "@depcount/unused-skill": "^0.1.0" },
        }),
      });

      const other = await createTestContext({ orgSlug: "otherorg" });
      await seedPackage({
        id: "@otherorg/agent",
        orgId: other.orgId,
        createdBy: other.user.id,
        draftManifest: agentManifest("@otherorg/agent", {
          skills: { "@depcount/unused-skill": "^0.1.0" },
        }),
      });

      const items = await listOrgItems(ctx.orgId, CONFIG_BY_TYPE.skill, [ctx.defaultSpaceId]);
      const byId = new Map(items.map((i) => [i.id, i.used_by_agents]));
      expect(byId.get("@depcount/unused-skill")).toBe(0);
      expect(byId.get("@depcount/shared-skill")).toBe(2);
    });

    it("counts an agent once whatever maps name the package, and never a package's own declaration", async () => {
      await seedPackage({
        id: "@depcount/skill-one",
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        type: "skill",
        createdBy: ctx.user.id,
        // Self-reference: neither counted nor blocking its own deletion (`findDependentPackages`).
        draftManifest: agentManifest("@depcount/skill-one", {
          skills: { "@depcount/skill-one": "^0.1.0" },
        }),
      });
      await seedSpacePackage(ctx.defaultSpaceId, "@depcount/skill-one");
      await seedPackage({
        id: "@depcount/agent-c",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: agentManifest("@depcount/agent-c", {
          skills: { "@depcount/skill-one": "^0.1.0" },
          integrations: { "@depcount/skill-one": "^0.1.0" },
        }),
      });

      const items = await listOrgItems(ctx.orgId, CONFIG_BY_TYPE.skill, [ctx.defaultSpaceId]);
      const row = items.find((i) => i.id === "@depcount/skill-one");
      // agent-c, once for its two entries; not the self-reference
      expect(row?.used_by_agents).toBe(1);
      // The same package is deletable as far as its own manifest goes.
      const item = await getOrgItem(ctx.orgId, "@depcount/skill-one", CONFIG_BY_TYPE.skill);
      expect(item?.dependents.map((a) => a.id)).toEqual(["@depcount/agent-c"]);
    });

    it("survives a manifest whose dependency map is not an object", async () => {
      await seedPackage({
        id: "@depcount/broken-agent",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: { name: "@depcount/broken-agent", dependencies: { skills: "nonsense" } },
      });
      await seedPackage({
        id: "@depcount/no-manifest",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: null,
      });

      const items = await listOrgItems(ctx.orgId, CONFIG_BY_TYPE.skill, [ctx.defaultSpaceId]);
      const byId = new Map(items.map((i) => [i.id, i.used_by_agents]));
      expect(byId.get("@depcount/shared-skill")).toBe(2);
    });
  });

  describe("dependent packages (getOrgItem / deleteOrgItem)", () => {
    beforeEach(async () => {
      await seedPackage({
        id: "@depcount/used-skill",
        orgId: ctx.orgId,
        type: "skill",
        createdBy: ctx.user.id,
      });
      await seedPackage({
        id: "@depcount/free-skill",
        orgId: ctx.orgId,
        type: "skill",
        createdBy: ctx.user.id,
      });
      await seedPackage({
        id: "@depcount/consumer",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: {
          ...agentManifest("@depcount/consumer", {
            skills: { "@depcount/used-skill": "^0.1.0" },
          }),
          display_name: "Consumer Agent",
        },
      });
    });

    it("reports the dependent with its manifest display_name", async () => {
      const item = await getOrgItem(ctx.orgId, "@depcount/used-skill", CONFIG_BY_TYPE.skill);
      expect(item?.dependents).toEqual([
        { id: "@depcount/consumer", display_name: "Consumer Agent", type: "agent" },
      ]);
    });

    it("falls back to the package id when display_name is not a string", async () => {
      await seedPackage({
        id: "@depcount/unnamed",
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: {
          ...agentManifest("@depcount/unnamed", {
            skills: { "@depcount/free-skill": "^0.1.0" },
          }),
          display_name: 42,
        },
      });

      const item = await getOrgItem(ctx.orgId, "@depcount/free-skill", CONFIG_BY_TYPE.skill);
      expect(item?.dependents).toEqual([
        { id: "@depcount/unnamed", display_name: "@depcount/unnamed", type: "agent" },
      ]);
    });

    it("blocks deletion while referenced and allows it once free", async () => {
      const blocked = await deleteOrgItem(ctx.orgId, "@depcount/used-skill", CONFIG_BY_TYPE.skill);
      expect(blocked.ok).toBe(false);
      expect(blocked.error).toBe("IN_USE");
      expect(blocked.dependents?.map((d) => d.id)).toEqual(["@depcount/consumer"]);

      const free = await deleteOrgItem(ctx.orgId, "@depcount/free-skill", CONFIG_BY_TYPE.skill);
      expect(free.ok).toBe(true);
    });

    it("never reports a self-reference or another org's package as a dependent", async () => {
      await seedPackage({
        id: "@depcount/self-ref",
        orgId: ctx.orgId,
        type: "skill",
        createdBy: ctx.user.id,
        draftManifest: agentManifest("@depcount/self-ref", {
          skills: { "@depcount/self-ref": "^0.1.0" },
        }),
      });
      const other = await createTestContext({ orgSlug: "otherorg2" });
      await seedPackage({
        id: "@otherorg2/agent",
        orgId: other.orgId,
        createdBy: other.user.id,
        draftManifest: agentManifest("@otherorg2/agent", {
          skills: { "@depcount/self-ref": "^0.1.0" },
        }),
      });

      const item = await getOrgItem(ctx.orgId, "@depcount/self-ref", CONFIG_BY_TYPE.skill);
      expect(item?.dependents).toEqual([]);
    });
  });
});
