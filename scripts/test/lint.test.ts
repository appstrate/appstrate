// SPDX-License-Identifier: Apache-2.0

/**
 * `bun run lint` must not report success over a rule that stopped firing or a
 * file that stopped being read: oxlint says nothing in either case.
 *
 * The rules are held by seeded violations, not by reading the config: each seed
 * is a file at a path the repo really uses, linted under the real
 * `oxlint.config.ts` in a throwaway tree.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { assertIgnoredSetIsExact, KNOWN_IGNORED } from "../lint.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..");
const OXLINT = [process.execPath, join(REPO_ROOT, "node_modules/oxlint/bin/oxlint")];

interface Seed {
  /** What the seed proves, as the test's name. */
  name: string;
  path: string;
  code: string;
  /** The one rule (or bare message) expected, or null when the file must be clean. */
  rule: string | null;
}

const PI = `import { x } from "@earendil-works/pi-ai/dist/foo";\nexport const y = x;\n`;
const AUTH_CORE = (path: string) =>
  `import { x } from "@better-auth/core${path}";\nexport const y = x;\n`;
const IMPORTS = "eslint(no-restricted-imports)";
const SYNTAX = "appstrate(no-restricted-syntax)";
const REVOKED = `export const f = (db: any) => db.set({ revoked: new Date() }); // oxlint-disable-line typescript/no-explicit-any\n`;
const component = (body: string) =>
  `import { useEffect, useState } from "react";\nexport function C({ a }: { a: number }) {\n${body}\n}\n`;

const SEEDS: Seed[] = [
  // ─── Architectural imports ───
  {
    name: "core imports no other workspace package",
    path: "packages/core/src/seed-env.ts",
    code: `import { getEnv } from "@appstrate/env";\nexport const y = getEnv;\n`,
    rule: IMPORTS,
  },
  {
    name: "core imports the Pi SDK nowhere, tests included",
    path: "packages/core/test/seed-pi.ts",
    code: PI,
    rule: IMPORTS,
  },
  {
    name: "the CLI reaches the Pi SDK through its barrel",
    path: "apps/cli/src/seed.ts",
    code: PI,
    rule: IMPORTS,
  },
  {
    name: "the sidecar reaches the Pi SDK nowhere",
    path: "sandbox/sidecar/seed.ts",
    code: PI,
    rule: IMPORTS,
  },
  { name: "a barrel may import it", path: "apps/cli/src/lib/pi-sdk.ts", code: PI, rule: null },
  {
    name: "a sandbox test may import it",
    path: "sandbox/sidecar/test/seed.ts",
    code: PI,
    rule: null,
  },
  {
    name: "the API keeps the Pi ban beside its better-auth one",
    path: "apps/api/src/seed-pi.ts",
    code: PI,
    rule: IMPORTS,
  },
  ...[
    "",
    "/oauth2",
    "/utils",
    "/utils/url",
    "/utils/host/x",
    "/utils/hosts",
    "/util",
    "/u",
    "/utils/h",
  ].map((path, i) => ({
    name: `the API does not import @better-auth/core${path}`,
    path: `apps/api/test/seed-auth-${i}.ts`,
    code: AUTH_CORE(path),
    rule: IMPORTS,
  })),
  {
    name: "but may import @better-auth/core/utils/host",
    path: "apps/api/src/seed-host.ts",
    code: AUTH_CORE("/utils/host"),
    rule: null,
  },
  {
    name: "a page goes through useAuth, not auth-client",
    path: "apps/web/src/pages/seed-auth.ts",
    code: `import { a } from "../lib/auth-client";\nexport const y = a;\n`,
    rule: IMPORTS,
  },
  {
    name: "the auth seam may import it",
    path: "apps/web/src/hooks/use-auth.ts",
    code: `import { a } from "../lib/auth-client";\nexport const y = a;\n`,
    rule: null,
  },
  {
    name: "the auth seam keeps the raw-message ban",
    path: "apps/web/src/hooks/seed-message.ts",
    code: `import { getErrorMessage } from "@appstrate/core/errors";\nexport const y = getErrorMessage;\n`,
    rule: IMPORTS,
  },

  // ─── Restricted syntax ───
  ...["email", "url", "uuid"].map((format) => ({
    name: `Zod 4: z.string().${format}() is refused`,
    path: `packages/db/src/seed-${format}.ts`,
    code: `import { z } from "zod";\nexport const s = z.string().${format}();\n`,
    rule: SYNTAX,
  })),
  {
    name: "an OAuth token row is never marked `revoked`",
    path: "apps/api/src/seed-revoked.ts",
    code: REVOKED,
    rule: SYNTAX,
  },
  {
    name: "a command renders clack through lib/ui.ts",
    path: "apps/cli/src/commands/seed-clack.ts",
    code: `import * as clack from "@clack/prompts";\nclack.log.warn("x");\n`,
    rule: SYNTAX,
  },
  {
    name: "a command writes through its CommandIO",
    path: "apps/cli/src/commands/seed-stream.ts",
    code: `process.stdout.write("x");\n`,
    rule: SYNTAX,
  },
  {
    name: "a file that owns its stream contract may write to it",
    path: "apps/cli/src/commands/runner.ts",
    code: `process.stdout.write("x");\n`,
    rule: null,
  },
  {
    name: "but still renders clack through lib/ui.ts",
    path: "apps/cli/src/commands/lifecycle.ts",
    code: `import * as clack from "@clack/prompts";\nclack.intro("x");\n`,
    rule: SYNTAX,
  },
  {
    name: "a test does not take over process.exit, even through a cast",
    path: "packages/db/test/seed-exit.ts",
    code: `(process as unknown as { exit: () => void }).exit = () => {};\n`,
    rule: SYNTAX,
  },
  {
    name: "a test does not spy on the global stdout",
    path: "packages/db/test/seed-spy.ts",
    code: `import { spyOn } from "bun:test";\nspyOn(process.stdout, "write");\n`,
    rule: SYNTAX,
  },
  {
    name: "a row's « … » menu takes its own props only",
    path: "apps/web/src/components/seed-row.tsx",
    code: `import { TableRowActions } from "./table-row-actions";\nexport const R = () => <TableRowActions className="x" />;\n`,
    rule: SYNTAX,
  },
  {
    name: "no button beside a row's « … » menu",
    path: "apps/web/src/components/seed-row-button.tsx",
    code: `import { Button, TableRowActions } from "./x";\nexport const R = () => (\n  <td>\n    <Button />\n    <TableRowActions />\n  </td>\n);\n`,
    rule: SYNTAX,
  },
  {
    name: "a stack is flex + gap, not space-y",
    path: "apps/web/src/components/seed-space.tsx",
    code: `export const R = () => <div className="p-2 space-y-4" />;\n`,
    rule: SYNTAX,
  },

  // ─── Type-aware ───
  {
    name: "a floating promise in backend code",
    path: "apps/api/src/seed-floating.ts",
    code: `const f = async () => 1;\nexport const g = () => {\n  f();\n};\n`,
    rule: "typescript(no-floating-promises)",
  },
  {
    name: "an async callback where void is expected",
    path: "packages/core/src/seed-misused.ts",
    code: `const on = (cb: () => void) => cb();\non(async () => {});\n`,
    rule: "typescript(no-misused-promises)",
  },
  {
    name: "an await on a non-promise",
    path: "scripts/seed-await.ts",
    code: `export const f = async (n: number) => await n;\n`,
    rule: "typescript(await-thenable)",
  },
  {
    name: "a test may await a bun:test matcher",
    path: "packages/core/src/seed.test.ts",
    code: `export const f = async (n: number) => await n;\n`,
    rule: null,
  },
  {
    name: "a cast that changes nothing, in the SPA",
    path: "apps/web/src/lib/seed-cast.ts",
    code: `export const f = (n: number) => n as number;\n`,
    rule: "typescript(no-unnecessary-type-assertion)",
  },

  // ─── General ───
  {
    name: "an explicit any",
    path: "packages/db/src/seed-any.ts",
    code: `export const a: any = 1;\n`,
    rule: "typescript(no-explicit-any)",
  },
  {
    name: "an unused variable",
    path: "scripts/seed-unused.ts",
    code: `const a = 1;\n`,
    rule: "eslint(no-unused-vars)",
  },
  {
    name: "a rethrow that drops the caught error",
    path: "apps/api/src/seed-rethrow.ts",
    code: `export const f = () => {\n  try {\n    f();\n  } catch (err) {\n    throw new Error(String(err));\n  }\n};\n`,
    rule: "eslint(preserve-caught-error)",
  },
  {
    name: "console.* in application source",
    path: "packages/ui/src/seed-console.ts",
    code: `console.log(1);\n`,
    rule: "eslint(no-console)",
  },
  {
    name: "a script may print",
    path: "scripts/seed-print.ts",
    code: `console.log(1);\n`,
    rule: null,
  },
  {
    name: "plain JavaScript is linted too",
    path: "scripts/seed-plain.js",
    code: `export const o = { a: 1, a: 2 };\n`,
    rule: "eslint(no-dupe-keys)",
  },
  {
    name: "a disable comment that disables nothing",
    path: "scripts/seed-stale.ts",
    code: `// oxlint-disable-next-line no-console\nexport const a = 1;\n`,
    rule: "Unused oxlint-disable directive (no problems were reported).",
  },

  // ─── React ───
  {
    name: "a hook called conditionally",
    path: "apps/web/src/components/seed-hook.tsx",
    code: component(
      `  if (a) useEffect(() => {}, []);\n  const [s] = useState(0);\n  return <p>{s}</p>;`,
    ),
    rule: "react-hooks(rules-of-hooks)",
  },
  {
    name: "a missing effect dependency",
    path: "packages/module-chat/src/ui/seed-deps.tsx",
    code: component(
      `  const [s, set] = useState(0);\n  useEffect(() => {\n    if (a > 1) queueMicrotask(() => set(a));\n  }, []);\n  return <p>{s}</p>;`,
    ),
    rule: "react-hooks(exhaustive-deps)",
  },
  {
    name: "state set synchronously in an effect",
    path: "packages/ui/src/seed-effect.tsx",
    code: component(
      `  const [s, set] = useState(0);\n  useEffect(() => {\n    set(a);\n  }, [a]);\n  return <p>{s}</p>;`,
    ),
    rule: "react(set-state-in-effect)",
  },
  {
    name: "but the vendored shadcn primitives are left as upstream wrote them",
    path: "packages/ui/src/components/carousel.tsx",
    code: component(
      `  const [s, set] = useState(0);\n  useEffect(() => {\n    set(a);\n  }, [a]);\n  return <p>{s}</p>;`,
    ),
    rule: null,
  },
];

describe("oxlint.config.ts, by seeded violation", () => {
  let tree: string;
  const reported = new Map<string, string[]>();

  beforeAll(async () => {
    tree = mkdtempSync(join(tmpdir(), "lint-seeds-"));
    cpSync(join(REPO_ROOT, "oxlint.config.ts"), join(tree, "oxlint.config.ts"));
    mkdirSync(join(tree, "scripts/lib"), { recursive: true });
    cpSync(
      join(REPO_ROOT, "scripts/lib/oxlint-plugin.ts"),
      join(tree, "scripts/lib/oxlint-plugin.ts"),
    );
    symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"));
    await Bun.write(
      join(tree, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, module: "esnext", jsx: "react-jsx", noEmit: true },
      }),
    );
    for (const { path, code } of SEEDS) {
      mkdirSync(dirname(join(tree, path)), { recursive: true });
      await Bun.write(join(tree, path), code);
    }

    const run = Bun.spawnSync({
      cmd: [...OXLINT, "-f", "json", ...SEEDS.map((seed) => seed.path)],
      cwd: tree,
    });
    const { diagnostics } = JSON.parse(run.stdout.toString()) as {
      diagnostics: { filename: string; code?: string; message: string }[];
    };
    for (const { filename, code, message } of diagnostics) {
      reported.set(filename, [...(reported.get(filename) ?? []), code ?? message]);
    }
  });
  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  it("seeds each path once", () => {
    expect(new Set(SEEDS.map((seed) => seed.path)).size).toBe(SEEDS.length);
  });

  for (const { name, path, rule } of SEEDS) {
    it(`${rule === null ? "allows" : "reports"}: ${name}`, () => {
      expect({ path, reported: [...new Set(reported.get(path) ?? [])] }).toEqual({
        path,
        reported: rule === null ? [] : [rule],
      });
    });
  }

  it("exits non-zero on a rule that is only a warning", () => {
    const run = Bun.spawnSync({
      cmd: [...OXLINT, "packages/module-chat/src/ui/seed-deps.tsx"],
      cwd: tree,
    });
    expect(run.stdout.toString()).toContain("exhaustive-deps");
    expect(run.exitCode).not.toBe(0);
  });
});

describe("the ignored set", () => {
  it("accepts exactly the documented set", () => {
    expect(() => assertIgnoredSetIsExact(KNOWN_IGNORED)).not.toThrow();
  });

  it("throws when `ignorePatterns` swallows files nobody documented", () => {
    expect(() => assertIgnoredSetIsExact([...KNOWN_IGNORED, "apps/api/src/index.ts"])).toThrow(
      /apps\/api\/src\/index\.ts/,
    );
  });

  it("throws when a documented entry has stopped excluding anything", () => {
    expect(() => assertIgnoredSetIsExact([])).toThrow(/no longer match an ignored/);
  });

  it("fails the gate itself when a pattern widens", () => {
    const run = Bun.spawnSync({
      cmd: [process.execPath, "scripts/lint.ts", "--ignore-pattern", "apps/api/**"],
      cwd: REPO_ROOT,
    });
    expect(run.stderr.toString()).toContain("tracked file(s) were handed to oxlint and not read");
    expect(run.exitCode).not.toBe(0);
  });
});
