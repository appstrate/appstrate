// SPDX-License-Identifier: Apache-2.0

/**
 * Verify what the documentation says that a machine can check, over every tracked Markdown file:
 *
 *   1. a relative link, a link to a file of this repository on GitHub and a repository path in
 *      code font name something that exists, anchor included;
 *   2. an endpoint (`GET /api/runs/{id}`, or a path in code font) is in the OpenAPI spec;
 *   3. a `bun run <script>` names a script of a `package.json`;
 *   4. a page of `docs/site` follows the rules of `docs/site/README.md`: frontmatter, its
 *      folder's `meta.json`, no dash as punctuation, no paragraph above `MAX_PARAGRAPH_WORDS`,
 *      no link that bears the title of one page and leads to another;
 *   5. a variable set for `curl … | bash` is set on the shell that reads it, not on `curl`;
 *   6. every refusal code the platform emits is on `docs/site/api/errors.mdx`, and that page names
 *      no code the platform does not emit.
 *
 * Links between the site's pages are checked where they resolve, by the site's own build
 * (`docs/web/scripts/postbuild.ts`). `docs/ENV.md` has its own gate (`verify-env-docs.ts`).
 *
 * Usage: bun scripts/verify-docs.ts
 */
import "./lib/placeholder-secrets.ts";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { buildOpenApiSpec } from "../apps/api/src/openapi/index.ts";
import { linesOf, MAX_PARAGRAPH_WORDS, overlongParagraphs, proseOf } from "./lib/markdown.ts";
import { collectModuleOpenApi } from "./lib/module-openapi.ts";
import { EMITTED_OUT_OF_SIGHT, FORWARDED, literalCodes } from "./lib/refusal-codes.ts";
import { trackedFiles, trackedIndexFiles } from "./lib/tracked-files.ts";
import { CODE_TO_SPEC_ALLOWLIST } from "./lib/undocumented-endpoints.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const SITE = "docs/site/";

/** Files that quote the past, or the API of someone else (an integration's `INTEGRATION.md`). */
const NOT_OURS_TO_CHECK = /(^|\/)CHANGELOG\.md$|^scripts\/system-packages\//;

export interface Finding {
  file: string;
  line: number;
  message: string;
}

const codeSpans = (text: string): string[] =>
  [...text.matchAll(/(`+)(.+?)\1/g)].map((m) => m[2]!.trim());

/** The anchors GitHub gives the headings of a Markdown file, and those written in HTML. */
export function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  for (const { text, fenced } of linesOf(markdown)) {
    for (const [, id] of text.matchAll(/<a\s[^>]*?(?:id|name)="([^"]+)"/g)) anchors.add(id!);
    const heading = fenced ? undefined : /^#{1,6}\s+(.+?)\s*#*$/.exec(text)?.[1];
    if (!heading) continue;
    const slug = heading
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replaceAll(" ", "-");
    let anchor = slug;
    for (let n = 1; anchors.has(anchor); n++) anchor = `${slug}-${n}`;
    anchors.add(anchor);
  }
  return anchors;
}

interface Repository {
  exists(path: string): boolean;
  /** Whether a file of the repository has a path that ends with this one. */
  endsWith(path: string): boolean;
  read(path: string): string;
}

const GITHUB_FILE = /^https:\/\/github\.com\/appstrate\/appstrate\/(?:blob|tree)\/main\/([^#?]*)/;

/** Links to a file of the repository, relative or on GitHub, that lead nowhere. */
export function brokenLinks(file: string, markdown: string, repo: Repository): Finding[] {
  const findings: Finding[] = [];
  for (const { text, number, fenced } of linesOf(markdown)) {
    if (fenced) continue;
    const prose = text.replace(/(`+)(.+?)\1/g, (code) => (code.includes("](") ? "" : code));
    for (const [, href] of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) {
      const onGithub = GITHUB_FILE.exec(href!)?.[1];
      if (onGithub === undefined && /^(?:[a-z][a-z+.-]*:|\/)/i.test(href!)) continue;
      // The site's build checks the anchors of its own pages.
      if (onGithub === undefined && file.startsWith(SITE) && file.endsWith(".mdx")) continue;
      const [path = "", anchor] = (
        onGithub === undefined ? href! : href!.slice(href!.indexOf(onGithub))
      ).split("#");
      const target =
        onGithub !== undefined
          ? decodeURIComponent(path)
          : path === ""
            ? file
            : normalize(join(dirname(file), decodeURIComponent(path)));
      if (target !== file && !repo.exists(target)) {
        findings.push({ file, line: number, message: `link to a missing file: ${href}` });
      } else if (anchor && target.endsWith(".md")) {
        const anchors = anchorsOf(target === file ? markdown : repo.read(target));
        if (anchors.has(anchor)) continue;
        findings.push({ file, line: number, message: `link to a missing anchor: ${href}` });
      }
    }
  }
  return findings;
}

const ROOTS =
  "apps|packages|scripts|docs|sandbox|system-packages|deploy|examples|\\.github|\\.claude";
/** What a build or a tool writes, absent from a fresh clone, and the directory a doc says not to create. */
const NOT_TRACKED = new Set(["apps/web/dist", ".claude/worktrees", "docs/adr/"]);
/** From the root of the repository, a file or a directory; from anywhere else, a file. */
const REPO_PATH = new RegExp(
  `^(?:\\./)?((?:${ROOTS})/[\\w@./-]*[\\w/]|[\\w@.-]+(?:/[\\w@.-]+)+\\.(?:tsx?|sql|sh|ya?ml|mdx?))(?::\\d+(?:-\\d+)?)?$`,
);

/**
 * Repository paths in code font that name no file or directory. A path that does not start at the
 * root is written from a directory the reader knows (`services/run-wait.ts`): some file of the
 * repository has to end with it.
 */
export function missingPaths(file: string, markdown: string, repo: Repository): Finding[] {
  const findings: Finding[] = [];
  for (const { text, number, fenced } of linesOf(markdown)) {
    if (fenced) continue;
    for (const span of codeSpans(text)) {
      const path = REPO_PATH.exec(span)?.[1];
      if (!path || NOT_TRACKED.has(path) || repo.exists(path) || repo.endsWith(path)) continue;
      if (path.startsWith("../") && repo.exists(join(dirname(file), path))) continue;
      findings.push({ file, line: number, message: `path that does not exist: ${span}` });
    }
  }
  return findings;
}

/** A package takes two segments or one: `{scope}/{name}`, `@acme/support`, `{packageId}`. */
const onePackage = (path: string): string =>
  path.replace(/\/(?:\{scope\}|:scope|<scope>|@[^/]+)\/[^/]+/g, "/{packageId}");

/** Endpoints, matched the way a document writes them. */
export class Endpoints {
  readonly #routes: { segments: string[]; method: string }[];

  /** `endpoints`: `METHOD /path/{parameter}`. */
  constructor(endpoints: Iterable<string>) {
    this.#routes = [...endpoints].map((endpoint) => {
      const [method = "", path = ""] = endpoint.split(" ");
      return { method, segments: onePackage(path).split("/").slice(1) };
    });
  }

  /**
   * Whether an endpoint has this method and path, where `…` stands for any segments. A path that
   * ends with `*`, `…` or `...`, and one written without its method, may stop at a parent.
   */
  has(method: string | null, path: string): boolean {
    const [head = "", ...tail] = onePackage(path)
      .replace(/(?:\*+|\.\.\.)$/, "…")
      .split("…");
    const start = head.split("/").slice(1).filter(Boolean);
    const end = tail.at(-1)?.split("/").filter(Boolean) ?? [];
    const open = tail.length > 0 || method === null;
    return this.#routes.some(
      ({ method: have, segments }) =>
        (method === null || method === have) &&
        (open ? segments.length >= start.length + end.length : segments.length === start.length) &&
        start.every((want, i) => sameSegment(want, segments[i]!)) &&
        end.every((want, i) => sameSegment(want, segments[segments.length - end.length + i]!)),
    );
  }
}

const PARAMETER = /^(?:\{.+\}|:.+|<.+>|\$.+|\*)$/;
const sameSegment = (a: string, b: string): boolean =>
  a === b || PARAMETER.test(a) || PARAMETER.test(b);

const VERBS = "GET|POST|PUT|PATCH|DELETE";
/** Methods, then a path: `GET /api/runs`, `PUT`/`DELETE` `/api/x`, `| POST | /api/x |`. */
const ENDPOINT = new RegExp(
  `\\b((?:${VERBS})(?:[\`\\s]*(?:/|,|\\||and|or)[\`\\s]*(?:${VERBS}))*)[\`\\s|"]+(?:-H \\S+ )*(?:(https?://[^\\s/\`]+))?(/api/(?:<[^>]*>|\\{[^}]*\\}|\\[[^\\]]*\\]|[^\\s\`"'|)\\\\])*)`,
  "g",
);

/** The paths a document writes in one: `/api/x[/{id}]`, `/api/x/{a,b}`, without query nor full stop. */
function writtenPaths(text: string): string[] {
  const path = text
    .replace(/(?:[?#]|\[\?).*$/, "")
    .replace(/(?<!\.\.)[.,;:]+$/, "")
    .replace(/\/$/, "");
  const optional = /\[(\/[^\]]*)\]/.exec(path);
  if (optional) return [path.replace(optional[0], ""), path.replace(optional[0], optional[1]!)];
  const either = /\{([^}]*[,|][^}]*)\}/.exec(path);
  if (either) {
    return either[1]!
      .split(/[,|]/)
      .flatMap((option) => writtenPaths(path.replace(either[0], option.trim())));
  }
  return [path];
}

/** Better Auth's own routes, which it serves under this prefix and the spec declares in part. */
const BETTER_AUTH = "/api/auth/";

/** Endpoints neither the spec nor the list of those it leaves out has. */
export function unknownEndpoints(file: string, markdown: string, endpoints: Endpoints): Finding[] {
  const findings: Finding[] = [];
  const check = (line: number, method: string | null, written: string) => {
    for (const path of writtenPaths(written)) {
      if (path.startsWith(BETTER_AUTH) || endpoints.has(method, path)) continue;
      const message = `endpoint not in the spec: ${method === null ? "" : `${method} `}${path}`;
      findings.push({ file, line, message });
    }
  };
  for (const { text, number, fenced } of linesOf(markdown)) {
    const withMethod = [...text.matchAll(ENDPOINT)];
    for (const [, verbs, host, path] of withMethod) {
      if (host && !/appstrate|localhost|example|your/.test(host)) continue;
      for (const verb of verbs!.match(new RegExp(VERBS, "g"))!) check(number, verb, path!);
    }
    if (fenced) continue;
    for (const span of codeSpans(text)) {
      if (/^\/api\/\S+$/.test(span) && !withMethod.some(([, , , path]) => path === span)) {
        check(number, null, span);
      }
    }
  }
  return findings;
}

/** `bun run <script>` where no `package.json` of the repository has the script. */
export function unknownScripts(
  file: string,
  markdown: string,
  scripts: ReadonlySet<string>,
): Finding[] {
  return linesOf(markdown).flatMap(({ text, number }) =>
    [...text.matchAll(/\bbun run (?:--\S+ )*([a-z][\w:-]*)(?![\w./*-])/g)]
      .filter(([, script]) => !scripts.has(script!))
      .map(([command]) => ({
        file,
        line: number,
        message: `script that does not exist: ${command}`,
      })),
  );
}

/** `NAME=value curl … | bash`: the variable reaches `curl`, and the script it pipes into never sees it. */
export function variablesLostToCurl(file: string, markdown: string): Finding[] {
  const lost =
    /\b([A-Z][A-Z0-9_]*)=(?:"[^"\n]*"|'[^'\n]*'|[^\s"'`])*[ \t]+(?:\\\n\s*)?curl\b[^\n|`]*\|\s*(?:sudo\s+)?(?:ba|z)?sh\b/g;
  return [...markdown.matchAll(lost)].map(({ 1: name, index }) => ({
    file,
    line: markdown.slice(0, index).split("\n").length,
    message: `${name} is set on curl, not on the script: write curl … | ${name}=… bash`,
  }));
}

/** The rules of `docs/site/README.md` a page breaks. */
export function sitePageProblems(file: string, mdx: string, listed: boolean): Finding[] {
  const findings: Finding[] = [];
  const add = (line: number, message: string) => findings.push({ file, line, message });
  const frontmatter = /^---\n[\s\S]*?\n---\n/.exec(mdx)?.[0] ?? "";
  const head = frontmatter.split("\n").length - 1;
  for (const field of ["title", "description"]) {
    if (!new RegExp(`^${field}: *\\S`, "m").test(frontmatter))
      add(1, `frontmatter without ${field}`);
  }
  if (!listed) add(1, "page missing from its folder's meta.json");
  const body = linesOf(mdx).slice(head);
  for (const line of body) {
    if (/—|\s--\s/.test(proseOf(line))) add(line.number, "dash used as punctuation");
  }
  for (const line of overlongParagraphs(body)) {
    add(line, `paragraph of more than ${MAX_PARAGRAPH_WORDS} words: split it, or make it a list`);
  }
  return findings;
}

/** The address of a page of the site: `docs/site/features/index.mdx` is `/features`. */
const siteRoute = (file: string): string =>
  file.slice(SITE.length - 1).replace(/(?:\/index)?\.mdx$/, "") || "/";

const titleOf = (mdx: string): string =>
  /^title: *"?(.*?)"? *$/m.exec(mdx)?.[1]?.toLowerCase() ?? "";

/** Links that bear the title of one page of the site and lead to another (`titles`: by address). */
export function mislabelledLinks(
  file: string,
  mdx: string,
  titles: ReadonlyMap<string, string>,
): Finding[] {
  const findings: Finding[] = [];
  const named = new Set(titles.values());
  for (const { text, number, fenced } of linesOf(mdx)) {
    if (fenced) continue;
    for (const [, label, route] of text.matchAll(/\[([^\][]+)\]\((\/[^)\s#]*)[^)]*\)/g)) {
      const title = titles.get(route!);
      const bears = label!.toLowerCase();
      if (title === undefined || title === bears || !named.has(bears)) continue;
      findings.push({
        file,
        line: number,
        message: `link with the title of another page: [${label}](${route})`,
      });
    }
  }
  return findings;
}

/** Emitted, and no caller of the HTTP API ever meets it, by reason. */
export const NOT_ON_ERRORS_PAGE = new Set<string>([
  // Not a problem code: a Zod issue code.
  "custom",
  // Carried by the server-rendered sign-in page to itself, never by a response.
  "login_link_expired",
  // Refusals the chat's own tools answer its model (`apps/api/src/services/chat-messages/run-tools.ts`).
  "agent_has_no_message_input",
  "agent_requires_other_input",
  "ambiguous_agent_name",
  "ambiguous_run_to_answer",
  "attached_file_not_sent",
  "no_run_to_continue",
  // Reasons of `checkCompanionFiles`: a response carries `missing_content` or `invalid_bundle`.
  "agent_empty_prompt",
  "agent_missing_prompt",
  "local_server_missing_entry_point",
  "skill_missing_skill_md",
  // Between `testModelConnection` and its route, which answers a plain 404.
  "model_not_found",
]);

/**
 * The errors page against the codes the platform emits: each is in code font on the page or has its
 * reason in `exempt`, each catalog row carries the anchor its `type` URI resolves to, and names a
 * code some source file writes (`written`). Codes compare in lower case.
 */
export function errorCodeProblems(
  file: string,
  mdx: string,
  emitted: ReadonlySet<string>,
  written: ReadonlySet<string>,
  exempt: ReadonlySet<string>,
): Finding[] {
  const findings: Finding[] = [];
  const named = new Set<string>();
  for (const { text, number, fenced } of linesOf(mdx)) {
    if (fenced) continue;
    for (const span of codeSpans(text)) named.add(span.toLowerCase());
    const row = /^\|\s*(?:<a id="([^"]+)" \/>)\s*`([^`]+)`/.exec(text);
    if (!row) continue;
    const [, anchor, code] = row;
    if (anchor !== `code-${code!.toLowerCase().replaceAll("_", "-")}`) {
      findings.push({
        file,
        line: number,
        message: `anchor that no type URI resolves to: ${anchor}`,
      });
    }
    if (!written.has(code!.toLowerCase())) {
      findings.push({ file, line: number, message: `code the platform does not emit: ${code}` });
    }
  }
  for (const code of [...emitted].sort()) {
    if (!named.has(code) && !exempt.has(code)) {
      findings.push({ file, line: 1, message: `emitted code missing from the page: ${code}` });
    }
  }
  for (const code of exempt) {
    if (!emitted.has(code) || named.has(code)) {
      findings.push({ file, line: 1, message: `stale NOT_ON_ERRORS_PAGE entry: ${code}` });
    }
  }
  return findings;
}

/** Whether the page, or the folder that holds it, is listed in the `meta.json` beside it. */
function isListed(file: string, repo: Repository): boolean {
  let path = file.replace(/\.mdx$/, "");
  while (!repo.exists(join(dirname(path), "meta.json"))) path = dirname(path);
  const { pages = [] } = JSON.parse(repo.read(join(dirname(path), "meta.json"))) as {
    pages?: string[];
  };
  return pages.includes(basename(path));
}

const tails = new Set(
  trackedIndexFiles(["*"], "file").flatMap((file) => {
    const segments = file.split("/");
    return segments.map((_, at) => segments.slice(at).join("/"));
  }),
);
const repository: Repository = {
  exists: (path) => existsSync(join(REPO_ROOT, path)),
  endsWith: (path) => tails.has(path),
  read: (path) => readFileSync(join(REPO_ROOT, path), "utf-8"),
};

export async function verifyDocs(
  repo: Repository = repository,
): Promise<{ files: number; found: Finding[] }> {
  const files = trackedFiles(["*.md", "*.mdx"], "Markdown file", "skip").filter(
    (file) => !NOT_OURS_TO_CHECK.test(file),
  );
  const modules = await collectModuleOpenApi();
  const { paths } = buildOpenApiSpec(modules.paths, modules.componentSchemas, modules.tags);
  const endpoints = new Endpoints([
    ...Object.entries(paths).flatMap(([path, item]) =>
      Object.keys(item as object).map((verb) => `${verb.toUpperCase()} ${path}`),
    ),
    ...[...CODE_TO_SPEC_ALLOWLIST].filter((endpoint) => !endpoint.endsWith("/*")),
  ]);
  const scripts = new Set(
    trackedFiles(["*package.json"], "manifest", "skip").flatMap((manifest) =>
      Object.keys((JSON.parse(repo.read(manifest)) as { scripts?: object }).scripts ?? {}),
    ),
  );
  const isPage = (file: string) => file.startsWith(SITE) && file.endsWith(".mdx");
  const titles = new Map(
    files.filter(isPage).map((file) => [siteRoute(file), titleOf(repo.read(file))]),
  );
  const found = files.flatMap((file) => {
    const markdown = repo.read(file);
    return [
      ...brokenLinks(file, markdown, repo),
      ...missingPaths(file, markdown, repo),
      ...unknownEndpoints(file, markdown, endpoints),
      ...unknownScripts(file, markdown, scripts),
      ...variablesLostToCurl(file, markdown),
      ...(isPage(file)
        ? [
            ...sitePageProblems(file, markdown, isListed(file, repo)),
            ...mislabelledLinks(file, markdown, titles),
          ]
        : []),
    ];
  });
  const errors = `${SITE}api/errors.mdx`;
  const emitted = new Set(
    [...(await literalCodes()), ...FORWARDED, ...EMITTED_OUT_OF_SIGHT].map((c) => c.toLowerCase()),
  );
  const sources = trackedFiles(["apps/api/src/*.ts", "packages/*/src/*.ts"], "source file", "skip");
  const written = new Set(
    sources.flatMap((source) =>
      [...repo.read(source).matchAll(/["'`]([A-Za-z][A-Za-z0-9_]*)["'`]/g)].map(([, name]) =>
        name!.toLowerCase(),
      ),
    ),
  );
  found.push(...errorCodeProblems(errors, repo.read(errors), emitted, written, NOT_ON_ERRORS_PAGE));
  return { files: files.length, found };
}

if (import.meta.main) {
  const { files, found } = await verifyDocs();
  for (const { file, line, message } of found) console.log(`  ${file}:${line}  ${message}`);
  if (found.length > 0) {
    console.log(`\n${found.length} documentation problem(s) across ${files} files.`);
    process.exit(1);
  }
  console.log(`✓ verify-docs: ${files} Markdown files, no problem.`);
  // The modules loaded for their OpenAPI paths keep the process open.
  process.exit(0);
}
