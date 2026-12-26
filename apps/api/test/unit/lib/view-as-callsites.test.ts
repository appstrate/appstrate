// SPDX-License-Identifier: Apache-2.0

/**
 * Static sweeps over the SOURCE for "view as role" (RBAC spec §6.7): no app, no
 * DB, no fixtures — the enforcement itself lives in
 * `test/integration/routes/view-as.test.ts`.
 */

import { describe, expect, it } from "bun:test";

describe("persona-sensitive call sites", () => {
  /**
   * Three greps, one rule: every site that answers "what does this caller
   * reach" must go through a persona-aware accessor, and every site that does
   * NOT is pinned here with why. A new call site fails this test on purpose —
   * it has to be reviewed against the preview before it ships.
   *
   * `.get("orgRole")` — the real role, which a preview deliberately leaves
   * untouched ({@link callerOrgRole} is the previewed one).
   * `loadSpaceMember(` / `loadSpaceAccess[ForIds](` / `membershipOn(` — the caller's
   * own rows, which a preview replaces with its overlay (`callerSpaceAccess`,
   * `personaMemberships`).
   * `orgPermissions(` — a role's org grants, which a preview intersects
   * (`orgHalfFor`).
   */
  interface Sweep {
    what: string;
    pattern: RegExp;
    control: string;
    allowlist: ReadonlyArray<[string, string]>;
  }

  const SWEEPS: Sweep[] = [
    {
      what: '`.get("orgRole")`',
      // Whitespace- and alias-tolerant: prettier may wrap the call, and
      // `space-context.ts` reaches the context through a `ctx` alias.
      pattern: /\.get\(\s*"orgRole"\s*\)/,
      control: "apps/api/src/lib/auth-pipeline.ts",
      allowlist: [
        [
          "apps/api/src/lib/auth-pipeline.ts",
          "resolves the REAL role the persona's eligibility is judged against",
        ],
        [
          "apps/api/src/lib/permission-audit.ts",
          "a denial trail must name the real role, persona or not",
        ],
        ["apps/api/src/lib/view-as.ts", "defines what real and previewed mean"],
        [
          "apps/api/src/middleware/org-path-context.ts",
          "membership existence, which a preview never changes",
        ],
        [
          "apps/api/src/middleware/space-context.ts",
          "membership existence gate before the persona is applied",
        ],
        [
          "apps/api/src/routes/organizations.ts",
          "two membership-existence gates; the who-manages-whom policy reads `callerOrgRole`",
        ],
        [
          "apps/api/src/routes/integrations.ts",
          "the real role a connection list's share targets are judged under; `orgHalfFor` applies the persona",
        ],
        [
          "apps/api/src/services/chat-messages/author.ts",
          "the fallback behind the persona's role, which a message is written and answered as",
        ],
      ],
    },
    {
      what: "`loadSpaceMember(` / `loadSpaceAccess[ForIds](` / `membershipOn(`",
      pattern: /(?:loadSpaceMember|loadSpaceAccess(?:ForIds)?|membershipOn)\(/,
      control: "apps/api/src/lib/view-as.ts",
      allowlist: [
        ["apps/api/src/lib/space-role.ts", "defines `loadSpaceMember` and `membershipOn`"],
        [
          "apps/api/src/lib/space-lookup.ts",
          "defines `loadSpaceAccess`, and `actorRunSpaces`: the live grants of the actor a schedule or a run was saved with, whatever persona its caller previews",
        ],
        [
          "apps/api/src/lib/view-as.ts",
          "`callerSpaceAccess` / `callerSpaceAccessById`, the persona-aware accessors",
        ],
        [
          "apps/api/src/routes/realtime.ts",
          "SSE runs outside the pipeline; it overlays explicitly",
        ],
        [
          "apps/api/src/services/run-tree-launch.ts",
          "a run keeps no role preview: its child is judged on the live role of the run's actor, or of the creator of its API key under the key's scopes",
        ],
        [
          "apps/api/src/services/assistant/proposals.ts",
          "what the person may do, for a card their assistant proposes: a preview talks to no assistant, and the click asks the caller's own permissions again",
        ],
        [
          "apps/api/src/services/space-members.ts",
          "reads the TARGET member's row inside the write transaction, not the caller's — " +
            "including the one a removal reports `access_after` from (#1439)",
        ],
        [
          "apps/api/src/services/space-lookup.ts",
          "the listing's own join, bypassed by the overlay `listSpacesForPrincipal` takes",
        ],
      ],
    },
    {
      what: "`orgPermissions(`",
      pattern: /[^a-zA-Z]orgPermissions\(/,
      control: "apps/api/src/lib/view-as.ts",
      allowlist: [
        ["apps/api/src/lib/permissions.ts", "defines it"],
        [
          "apps/api/src/lib/space-role.ts",
          "`listOrgPermissionHolders` lists OTHER members by their live role (notification recipients), never the caller",
        ],
        ["apps/api/src/lib/view-as.ts", "`orgHalfFor`, the one site that applies a persona to it"],
        [
          "apps/api/src/lib/person-standing.ts",
          "what a person may do for a run's tools or a message, which no request of theirs carries: their live role, under the preview the message was sent with",
        ],
        [
          "apps/api/src/modules/oidc/auth/claims.ts",
          "mints a token's scope CEILING from the subject's role; a preview narrows per request, under it",
        ],
        [
          "apps/api/src/routes/org-roles.ts",
          "describes each role's grants, not the caller: a persona has nothing to narrow",
        ],
        [
          "apps/api/src/services/model-providers/credentials.ts",
          "the pairing redeem carries no request principal, hence no persona: it judges the minter's live role",
        ],
        [
          "apps/api/src/services/run-tree-launch.ts",
          "the org half of that same live role; the launch comes from a run's loop, with no request and no persona",
        ],
      ],
    },
  ];

  /**
   * Comments name these helpers freely, and only real call sites are the
   * subject. Whole comment lines are blanked rather than parsed out: a
   * regex-based comment stripper eats code the moment a string literal holds
   * `/*` (`app.on([...], "/api/auth/*", …)` does), and a line of code never
   * begins with `*`, `//` or `/*`. Newlines survive, so a call prettier
   * wrapped across lines still matches.
   */
  const stripCommentLines = (source: string): string =>
    source
      .split("\n")
      .map((line) => {
        const t = line.trimStart();
        return t.startsWith("*") || t.startsWith("//") || t.startsWith("/*") ? "" : line;
      })
      .join("\n");

  /** Every production source the sweeps read, comment lines blanked — read once for all of them. */
  let sources: Promise<Array<[path: string, source: string]>> | undefined;
  const readSources = (): Promise<Array<[string, string]>> =>
    (sources ??= (async () => {
      const root = `${import.meta.dir}/../../../../..`;
      const paths: string[] = [];
      for (const area of ["apps/api/src", "packages"]) {
        const glob = area === "packages" ? "*/src/**/*.ts" : "**/*.ts";
        for await (const relative of new Bun.Glob(glob).scan({ cwd: `${root}/${area}` })) {
          // Tests are not production call sites — the oidc module keeps its own
          // under `src/`, so they have to be excluded by path.
          if (relative.includes("/test/") || relative.endsWith(".test.ts")) continue;
          paths.push(`${area}/${relative}`);
        }
      }
      return Promise.all(
        paths.map(async (path): Promise<[string, string]> => [
          path,
          stripCommentLines(await Bun.file(`${root}/${path}`).text()),
        ]),
      );
    })());

  it.each(SWEEPS)("$what is read only where the allowlist says", async (sweep: Sweep) => {
    const found = (await readSources())
      .filter(([, source]) => sweep.pattern.test(source))
      .map(([path]) => path);
    // Positive control: a pattern that matched nothing would pass an empty
    // allowlist just as happily.
    expect(found).toContain(sweep.control);
    expect(found.sort()).toEqual(sweep.allowlist.map(([file]) => file).sort());
  });
});
