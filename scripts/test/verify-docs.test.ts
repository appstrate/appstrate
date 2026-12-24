// SPDX-License-Identifier: Apache-2.0

/** The documentation check: every rule with an input it refuses beside one it accepts. */
import { describe, expect, it } from "bun:test";
import {
  anchorsOf,
  brokenLinks,
  Endpoints,
  errorCodeProblems,
  mislabelledLinks,
  missingPaths,
  sitePageProblems,
  unknownEndpoints,
  unknownScripts,
  variablesLostToCurl,
  verifyDocs,
  type Finding,
} from "../verify-docs.ts";

const FILES: Record<string, string> = {
  "docs/guide.md": "# Guide\n\n## First step\n\n## First step\n\n## `api_call` — what it does\n",
  "apps/api/src/services/run-wait.ts": "",
};
const repo = {
  exists: (path: string) =>
    path in FILES || Object.keys(FILES).some((file) => file.startsWith(path.replace(/\/?$/, "/"))),
  endsWith: (path: string) => Object.keys(FILES).some((file) => file.endsWith(`/${path}`)),
  read: (path: string) => FILES[path]!,
};
const messages = (findings: Finding[]) => findings.map(({ message }) => message);

describe("anchorsOf", () => {
  it("numbers repeated headings and drops punctuation, as GitHub does", () => {
    expect([...anchorsOf(FILES["docs/guide.md"]!)]).toEqual([
      "guide",
      "first-step",
      "first-step-1",
      "api_call--what-it-does",
    ]);
  });

  it("reads no heading inside a code fence", () => {
    expect([...anchorsOf('```sh\n# a comment\n```\n<a id="code-x" />\n')]).toEqual(["code-x"]);
  });
});

describe("brokenLinks", () => {
  const check = (markdown: string, file = "docs/README.md") =>
    messages(brokenLinks(file, markdown, repo));

  it("follows relative links and links to this repository on GitHub, anchor included", () => {
    expect(check("[a](./guide.md) [b](guide.md#first-step-1) [c](#here)\n\n# Here")).toEqual([]);
    const github = "https://github.com/appstrate/appstrate/blob/main/docs";
    expect(check(`[a](${github}/guide.md#guide) [b](https://example.com/x)`)).toEqual([]);
    expect(check(`[a](./gone.md) [b](guide.md#gone) [c](${github}/gone.md)`)).toEqual([
      "link to a missing file: ./gone.md",
      "link to a missing anchor: guide.md#gone",
      `link to a missing file: ${github}/gone.md`,
    ]);
  });

  it("leaves the links between the site's pages to the site's build", () => {
    expect(check("[a](/features/gone)", "docs/site/features/runs.mdx")).toEqual([]);
  });
});

describe("missingPaths", () => {
  const check = (markdown: string) => messages(missingPaths("docs/README.md", markdown, repo));

  it("accepts a path from the root, a directory, a line number and the tail of a path", () => {
    const paths = [
      "apps/api/src/services/run-wait.ts:12",
      "apps/api/src/services/",
      "services/run-wait.ts",
    ];
    expect(check(paths.map((path) => `\`${path}\``).join(" "))).toEqual([]);
  });

  it("refuses a file that moved, wherever its path starts", () => {
    expect(check("`apps/api/src/run-wait.ts` and `lib/run-wait.ts`")).toEqual([
      "path that does not exist: apps/api/src/run-wait.ts",
      "path that does not exist: lib/run-wait.ts",
    ]);
  });
});

describe("unknownEndpoints", () => {
  const endpoints = new Endpoints([
    "GET /api/runs",
    "GET /api/runs/{id}",
    "POST /api/agents/{scope}/{name}/run",
    "PUT /api/integrations/{packageId}/default",
    "DELETE /api/integrations/{packageId}/default",
  ]);
  const check = (markdown: string) => messages(unknownEndpoints("docs/x.md", markdown, endpoints));

  it("matches an endpoint however a document writes it", () => {
    for (const written of [
      "`GET /api/runs?limit=5`",
      "`GET /api/runs/run_1`",
      "`POST /api/agents/@acme/support/run`",
      "| PUT | `/api/integrations/{scope}/{name}/default` |",
      "`PUT`/`DELETE /api/integrations/{packageId}/default`",
      "`GET /api/runs[/{id}]`",
      "`/api/integrations/…`",
      "`/api/runs*`",
      "curl -X POST http://localhost:3000/api/agents/@acme/support/run",
      "GET https://api.stripe.com/api/charges",
    ]) {
      expect({ written, found: check(written) }).toEqual({ written, found: [] });
    }
  });

  it("refuses a method, a path or one option of a group the spec lacks", () => {
    expect(check("`POST /api/runs`")).toEqual(["endpoint not in the spec: POST /api/runs"]);
    expect(check("`/api/flows`")).toEqual(["endpoint not in the spec: /api/flows"]);
    expect(check("`GET /api/{runs,flows}`")).toEqual(["endpoint not in the spec: GET /api/flows"]);
    expect(check("```sh\nappstrate api GET /api/flows\n```")).toEqual([
      "endpoint not in the spec: GET /api/flows",
    ]);
  });
});

describe("unknownScripts", () => {
  it("knows a script from a file run with bun", () => {
    const scripts = new Set(["check", "db:migrate"]);
    const markdown =
      "`bun run check`, `bun run scripts/x.ts`, `bun run db:migrate` and `bun run gone`";
    expect(messages(unknownScripts("x.md", markdown, scripts))).toEqual([
      "script that does not exist: bun run gone",
    ]);
  });
});

describe("variablesLostToCurl", () => {
  const check = (markdown: string) => messages(variablesLostToCurl("x.md", markdown));

  it("wants the variable on the shell that reads it", () => {
    expect(check("curl -fsSL https://x.dev | APPSTRATE_VERSION=1.2.3 bash")).toEqual([]);
    expect(check("TOKEN=abc curl https://x.dev/api")).toEqual([]);
    const written =
      '`VERSION=1 curl https://x.dev | bash`\n\nORG="Acme Inc" \\\n  curl https://x.dev | sh';
    expect(check(written)).toEqual([
      "VERSION is set on curl, not on the script: write curl … | VERSION=… bash",
      "ORG is set on curl, not on the script: write curl … | ORG=… bash",
    ]);
  });
});

describe("mislabelledLinks", () => {
  const titles = new Map([
    ["/features/tools", "tools"],
    ["/features/child-runs", "child runs"],
  ]);
  const check = (mdx: string) => messages(mislabelledLinks("docs/site/a.mdx", mdx, titles));

  it("refuses the title of one page on a link to another, whatever the anchor", () => {
    expect(check("[Child runs](/features/tools#child-runs)")).toEqual([
      "link with the title of another page: [Child runs](/features/tools)",
    ]);
  });

  it("accepts the title of the page it leads to, and words that are no title", () => {
    expect(check("[Child runs](/features/child-runs) [its tools](/features/tools)")).toEqual([]);
  });
});

describe("sitePageProblems", () => {
  const page = (body: string) => `---\ntitle: Runs\ndescription: What a run is\n---\n${body}`;
  const check = (mdx: string, listed = true) =>
    messages(sitePageProblems("docs/site/features/runs.mdx", mdx, listed));

  it("accepts a page that follows the rules", () => {
    expect(check(page("A run - one execution. `a -- b`\n\n| a | — |\n"))).toEqual([
      "dash used as punctuation",
    ]);
    expect(check(page("A run, `a — b`, `--flag`.\n"))).toEqual([]);
  });

  it("asks for the frontmatter and the entry in meta.json", () => {
    expect(check("---\ntitle: Runs\n---\n", false)).toEqual([
      "frontmatter without description",
      "page missing from its folder's meta.json",
    ]);
  });

  it("bounds a paragraph, each list item being its own", () => {
    const words = (count: number) => Array(count).fill("word").join(" ");
    expect(check(page(`${words(120)}\n\n- ${words(100)}\n- ${words(100)}\n`))).toEqual([]);
    expect(check(page(`${words(80)}\n${words(41)}\n`))).toEqual([
      "paragraph of more than 120 words: split it, or make it a list",
    ]);
  });
});

describe("errorCodeProblems", () => {
  const row = (code: string, anchor: string) => `| <a id="${anchor}" />\`${code}\` | 409 | … |`;
  const check = (mdx: string, emitted: string[], exempt: string[] = []) =>
    messages(
      errorCodeProblems(
        "errors.mdx",
        mdx,
        new Set(emitted),
        new Set(["agent_in_use"]),
        new Set(exempt),
      ),
    );

  it("holds the page and the code to each other", () => {
    expect(check(row("agent_in_use", "code-agent-in-use"), ["agent_in_use"])).toEqual([]);
    expect(check(row("agent_gone", "code-gone"), ["agent_in_use"])).toEqual([
      "anchor that no type URI resolves to: code-gone",
      "code the platform does not emit: agent_gone",
      "emitted code missing from the page: agent_in_use",
    ]);
  });

  it("refuses an exemption that covers nothing", () => {
    expect(check("", ["agent_in_use"], ["agent_in_use"])).toEqual([]);
    expect(check("`agent_in_use`", ["agent_in_use"], ["agent_in_use", "gone"])).toEqual([
      "stale NOT_ON_ERRORS_PAGE entry: agent_in_use",
      "stale NOT_ON_ERRORS_PAGE entry: gone",
    ]);
  });
});

describe("verifyDocs", () => {
  it("reads the whole tree, not an empty set", async () => {
    expect((await verifyDocs()).files).toBeGreaterThan(150);
  });
});
