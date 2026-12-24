// SPDX-License-Identifier: Apache-2.0

import { defineConfig, type DummyRuleMap } from "oxlint";
import type { RestrictedSyntax } from "./scripts/lib/oxlint-plugin.ts";

// Supply-chain guard: the single-vendor Pi SDK. Shared so the `apps/api` block
// below can re-state it — a later override REPLACES a rule's options rather than
// merging them, so a later block that re-declares
// `no-restricted-imports` for files this one already covers must carry every
// pattern that still applies to them.
const PI_SDK_BAN = {
  // `**` (not `*`) so deep subpaths like pi-ai/dist/foo are caught.
  group: ["@earendil-works/pi-*", "@earendil-works/pi-*/**"],
  message:
    "Import the Pi SDK only through the package-local pi-sdk barrel (pi-sdk.ts) — see docs/architecture/SUPPLY_CHAIN.md",
};
// Instance-identity guard. `@better-auth/core` modules hold state that is
// private to the module copy — `oauth2/verify.mjs` marks insufficient-scope
// errors in a module-level WeakSet — so a symbol must come from the SAME copy
// as the better-auth code that reads it. Reaching for `@better-auth/core/*`
// pins us to whichever copy the package manager happens to link for `apps/api`,
// which the peer graph decides, not us. `better-auth/*` re-exports the same
// symbols from the copy better-auth itself uses, so it is right whatever the
// graph does.
//
// `utils/host` is the one exception, and it is carved out here rather than
// disabled at the import site: `better-auth` re-exports no host classifier (its
// own `utils/url.mjs` deliberately keeps the zod-carrying one out of the client
// bundle), and `isLoopbackHost` is a pure predicate — no module state, so no
// identity to get wrong. `oidc/services/redirect-uri.ts` needs the very
// predicate DCR applies, and re-implementing it would drift.
const BETTER_AUTH_CORE_BAN = {
  // Everything under `@better-auth/core`, except `@better-auth/core/utils/host`
  // itself (deep subpaths of it stay banned). Spelled out because the regex
  // engine has no look-around and a gitignore-style `group` cannot re-include a
  // child of an excluded prefix.
  regex:
    "^@better-auth/core(?:$|/$|/[^u]|/u$|/u[^t]|/ut$|/ut[^i]|/uti$|/uti[^l]|/util$|/util[^s]|/utils$|/utils[^/]|/utils/$|/utils/[^h]|/utils/h$|/utils/h[^o]|/utils/ho$|/utils/ho[^s]|/utils/hos$|/utils/hos[^t]|/utils/host.)",
  message:
    "Import better-auth symbols through the `better-auth/*` facade (e.g. better-auth/oauth2), not `@better-auth/core/*` — see #1295.",
};
// Supersets, not directory rosters: a roster cannot survive the next config file
// somebody drops at a workspace root. `scripts/lint.ts` decides which files they
// apply to (the tracked ones). `//#lint`'s turbo `inputs` mirror this scope, or a
// finding would be reported once and then replayed away.
const ALL_TS = ["**/*.{ts,tsx}"];
const ALL_JS = ["**/*.{js,jsx,mjs,cjs}"];

// A table row is acted on in ONE way (apps/web/DESIGN_SYSTEM.md, « A row's end »): the « … » menu
// (`TableRowActions`) holds every action of the row, with no pencil, download or reconnect button
// beside it. A control that IS the setting (a role select, a switch) lives in its own column.
// shadcn spacing rule: a stack is `flex flex-col gap-*`, never `space-y-*` / `space-x-*` (the latter
// leaves a child's own margin overriding the spacing, and misses inline children).
const SPACING_UTILITY_BANS: RestrictedSyntax[] = [
  {
    selector: "Literal[value=/(^|\\s)space-[xy]-/]",
    message: "Use `flex flex-col gap-*` (or `flex gap-*`) instead of `space-x-*` / `space-y-*`.",
  },
  {
    selector: "TemplateElement[value.raw=/(^|\\s)space-[xy]-/]",
    message: "Use `flex flex-col gap-*` (or `flex gap-*`) instead of `space-x-*` / `space-y-*`.",
  },
];

const ROW_ACTION_BANS: RestrictedSyntax[] = [
  {
    selector:
      "JSXOpeningElement[name.name='TableRowActions'] > JSXAttribute:not([name.name=/^(menuLabel|isPending|renaming|disabledReason|actions)$/])",
    message: "TableRowActions takes the menu's own props only: put the action in the menu.",
  },
  {
    selector: "JSXOpeningElement[name.name='TableRowActions'] > JSXSpreadAttribute",
    message: "TableRowActions takes the menu's own props only: put the action in the menu.",
  },
  {
    selector:
      "JSXElement:has(JSXOpeningElement[name.name='TableRowActions']) > JSXElement > JSXOpeningElement[name.name=/^(Button|\\w*ConnectButton)$/]",
    message: "No button beside the row's « … » menu: put the action in the menu.",
  },
];

// Zod 4 string-format bans (single source of truth). Declared here because the
// CLI and test blocks below re-declare `no-restricted-syntax` for subsets of
// the same files — a later override replaces (not merges) a rule's options, so a later block that forgot these would silently switch the Zod
// guard off for `apps/cli/src/**` and `apps/cli/test/**`.
const ZOD4_STRING_FORMAT_BANS: RestrictedSyntax[] = [
  {
    selector:
      "CallExpression[callee.property.name='email'][callee.object.callee.object.name='z'][callee.object.callee.property.name='string']",
    message: "Zod 4: use z.email() instead of z.string().email().",
  },
  {
    selector:
      "CallExpression[callee.property.name='url'][callee.object.callee.object.name='z'][callee.object.callee.property.name='string']",
    message: "Zod 4: use z.url() instead of z.string().url().",
  },
  {
    selector:
      "CallExpression[callee.property.name='uuid'][callee.object.callee.object.name='z'][callee.object.callee.property.name='string']",
    message: "Zod 4: use z.uuid() instead of z.string().uuid().",
  },
];

// Better Auth reads a marked refresh token presented again as stolen and deletes
// every refresh token of the (client, user) pair on every resource. Platform code
// ends OAuth tokens through `services/oauth-token-revocation.ts` (delete), never
// by writing `revoked` on `oauth_refresh_tokens` / `oauth_access_tokens`. `revoked`
// exists only on those two tables (the others use `revokedAt`), so any `revoked`
// key in a write payload is a violation. Covers `.set({…})`, `.values({…})`,
// `.values([{…}])` and `onConflictDoUpdate({ set: {…} })`.
const REVOKED_KEY = "Property:matches([key.name='revoked'], [key.value='revoked'])";
const OAUTH_TOKEN_REVOKED_MESSAGE =
  "Never write `revoked` on OAuth token rows: Better Auth treats a marked refresh token presented again as stolen and deletes every refresh token of the (client, user) pair on every resource. End tokens through services/oauth-token-revocation.ts (delete).";
const OAUTH_TOKEN_REVOKED_BANS: RestrictedSyntax[] = [
  `CallExpression[callee.property.name=/^(set|values)$/] > ObjectExpression > ${REVOKED_KEY}`,
  `CallExpression[callee.property.name='values'] > ArrayExpression > ObjectExpression > ${REVOKED_KEY}`,
  `Property[key.name='set'] > ObjectExpression > ${REVOKED_KEY}`,
  `Property[key.name='update'] > ObjectExpression > ${REVOKED_KEY}`,
].map((selector) => ({ selector, message: OAUTH_TOKEN_REVOKED_MESSAGE }));

// Global-stream capture, banned in CLI tests. Two shapes are matched:
// assigning over `process.stdout.write` / `process.stderr.write` /
// `process.exit`, and `spyOn`-ing the two stream writes (which reaches the
// same global through a different door — the rule would be theatre without
// it). All three assignment selectors match through casts: the pattern this
// replaces wrote `(process as unknown as { exit: … }).exit = original`, so
// anchoring on `left.object.name === 'process'` would miss the exact code that
// caused the bug. They anchor on a `process` Identifier *descendant* of the
// assignment target instead, which the cast cannot hide.
//
// NOT covered, and deliberately so — each would need a selector broad enough
// to fire on innocent code, or type information an AST pass does not have. They are documented so nobody reads a green lint as proof of absence:
//   - aliasing:            `const p = process; p.stdout.write = fn`
//   - computed access:     `process["stdout"].write = fn`
//   - destructuring:       `const { stdout } = process; stdout.write = fn`
//   - defineProperty:      `Object.defineProperty(process, "exit", …)`
//   - a cast on the spy target: `spyOn(process.stdout as any, "write")`
// `spyOn(process, "exit")` is also intentionally allowed: install.test.ts uses
// it with a `finally` restore for the installer's terminal paths, which is a
// different problem from capturing output.
const globalIoBan = (target: string, selector: string): RestrictedSyntax => ({
  selector,
  message: `CLI tests must not take over the global ${target} (by assignment or \`spyOn\`). \`bun test\` runs every package in one process, so a global capture buffer also collects what other suites, libraries and the runner write — the assertion then fails non-deterministically and names an innocent test (issue #1180). Pass the command an injected CommandIO instead: createMemoryIO() from test/helpers/memory-io.ts.`,
});

// Message for both halves of the `process.*.write` ban below (stdout and
// stderr). Declared once so the two selectors can never disagree about what
// the rule is for.
const PROCESS_STREAM_MESSAGE =
  "Write through the command's `CommandIO` (`io.stdout.write` / `io.stderr.write`), never " +
  "`process.stdout.write` / `process.stderr.write`. The process-global streams are invisible " +
  "to an injected sink, so the output cannot be asserted on without capturing globals — the " +
  "coupling issue #1180 is about. If this command genuinely owns a different output contract " +
  "(a run's passthrough, a pre-sink host command), add it to this block's `excludeFiles` with the " +
  "reason, next to the ones already there.";

const CLACK_FUNNEL_MESSAGE =
  "Render through a `lib/ui.ts` wrapper (intro / outro / note / logInfo / logWarn / spinner / withSpinner / select / confirm / askText / cancel / exitWithError), never `clack.*` directly. Only `ui.ts` hands clack an `output`, so a direct call writes to the process-global stdout and is invisible to an injected CommandIO — the coupling issue #1180 is about. `clack.spinner()` additionally leaks its paint interval when the body throws; use `withSpinner`, or `spinner()` + a `finally` for a conditional start.";

// `@clack/prompts` funnel. Every byte the CLI renders through
// clack must go through a `lib/ui.ts` wrapper, because that is the only layer
// that hands clack an `output` — the seam a test injects a `CommandIO` into
// instead of swapping the process-global streams. A direct `clack.note(...)` /
// `clack.intro(...)` / `clack.log.warn(...)` writes to the real stdout by name
// and is invisible to any injected sink.
//
// The original form of this rule banned `clack.spinner` alone, which was the
// acute case: a spinner paints from a `setInterval` that only `stop()` clears,
// so a `start()` whose body throws leaks a writer for the rest of the process —
// invisible in the shipped CLI (the error exits it), fatal under `bun test`,
// where one process runs every suite and the frames land in someone else's
// capture. `withSpinner` owns the start/stop pair. The other 29 call sites had
// the same destination problem without the leak, and a guard naming one of
// thirty reads as coverage it does not have.
//
// Two selectors: `clack.x(...)` and `clack.log.x(...)` (`clack.log` is a
// namespace object, so the direct-member selector cannot see through it).
// `clack.isCancel(...)` is allow-listed — it is a type predicate over a
// returned symbol, renders nothing, and has no sink to route through.
// Bare MEMBER REFERENCES (`typeof clack.select`, `deps.note ?? clack.note`)
// are deliberately out of scope: `commands/install.ts` uses them as the
// production default of its own prompt-DI seams, and a call through such a
// local is not a call on `clack`.
const CLACK_FUNNEL_BANS: RestrictedSyntax[] = [
  {
    selector: "CallExpression[callee.object.name='clack']:not([callee.property.name='isCancel'])",
    message: CLACK_FUNNEL_MESSAGE,
  },
  {
    selector: "CallExpression[callee.object.object.name='clack']",
    message: CLACK_FUNNEL_MESSAGE,
  },
];

// The third door out of the command sink, and the most direct one. `2d71e0297`
// was titled "put every command's output behind the sink, AND ENFORCE IT" and
// enforced `console.*` (via no-console) and `clack.*` (above) — leaving the
// literal `process.stdout.write("…")` a new command could reach for, which
// passes `bun run check` untouched and is invisible to an injected CommandIO
// exactly like the other two.
const PROCESS_STREAM_BANS: RestrictedSyntax[] = [
  {
    selector:
      "CallExpression[callee.property.name='write'][callee.object.object.name='process'][callee.object.property.name='stdout']",
    message: PROCESS_STREAM_MESSAGE,
  },
  {
    selector:
      "CallExpression[callee.property.name='write'][callee.object.object.name='process'][callee.object.property.name='stderr']",
    message: PROCESS_STREAM_MESSAGE,
  },
];

// Who may call `clack.*` directly. `lib/ui.ts` is the funnel itself;
// `lib/io.ts` owns `DEFAULT_IO.cancel`, which is wired to `clack.cancel` there
// on purpose so the dependency arrow stays `ui.ts → io.ts` and never the
// reverse.
//
// `commands/install.ts` is on this list TEMPORARILY: it predates the sink and
// still carries `deps.select ?? clack.select` prompt-DI seams as the production
// defaults of its own installer prompts. It comes off the moment those seams
// are replaced by `lib/ui.ts` wrappers over an injected `CommandIO` — that one
// change is the whole condition, nothing else about the file matters here.
const CLACK_FUNNEL_EXEMPT = [
  "apps/cli/src/lib/ui.ts",
  "apps/cli/src/lib/io.ts",
  "apps/cli/src/commands/install.ts",
];

// Who owns a different output contract than the command sink. This list lives
// HERE rather than only in `lib/io.ts`'s docstring — a list a linter cannot
// read is documentation, not a rule. Each entry's reason is spelled out in that
// docstring: `run.ts` + `run/**` stream a run's own stdout/stderr through,
// `runner.ts` and `lifecycle.ts` are host-level commands that run before any
// command sink exists, `install.ts` predates the sink and keeps its own
// prompt-DI seams, and `cli.ts` is the top-level error handler that must still
// print when everything else has failed.
//
// It is a superset of `CLACK_FUNNEL_EXEMPT` and must not be confused with it:
// owning your own stream contract says nothing about rendering prompts and
// spinners outside `lib/ui.ts`, which is why the two config objects below
// exist.
const PROCESS_STREAM_EXEMPT = [
  "apps/cli/src/lib/ui.ts",
  "apps/cli/src/lib/io.ts",
  "apps/cli/src/cli.ts",
  "apps/cli/src/commands/run.ts",
  "apps/cli/src/commands/run/**/*.ts",
  "apps/cli/src/commands/runner.ts",
  "apps/cli/src/commands/lifecycle.ts",
  "apps/cli/src/commands/install.ts",
  // `lib/keyring.ts` emits ONE lifetime warning when the OS keyring is
  // unavailable, from a module with no command context and therefore no sink to
  // inject. The one exemption the io.ts docstring did not account for; named
  // here so it is a decision rather than an oversight.
  "apps/cli/src/lib/keyring.ts",
];

const AUTH_CLIENT_BAN = {
  // Matches "../lib/auth-client", "../../lib/auth-client" and
  // "@/lib/auth-client". Only hooks/use-auth.ts (the seam) may import it.
  regex: "(?:^|/)lib/auth-client$",
  message:
    "Auth flows must go through useAuth() (hooks/use-auth.ts) — the single seam that routes login/recovery/account actions through the OIDC hosted-login redirect when configured. Never import auth-client directly.",
};

// An `ApiError`'s raw message is the server's English `detail`: the SPA shows
// the translated refusal instead (apps/web/src/lib/mutation-error.ts).
const RAW_ERROR_MESSAGE_BAN = {
  group: ["@appstrate/core/errors"],
  importNames: ["getErrorMessage"],
  message:
    "Show errorMessage(err) (or toast through onMutationError) from lib/mutation-error — getErrorMessage prints the server's untranslated detail.",
};

/** ESLint's `js.configs.recommended`, less what oxlint has no stable rule for. */
const RECOMMENDED_JS = {
  "for-direction": "error",
  "no-async-promise-executor": "error",
  "no-case-declarations": "error",
  "no-compare-neg-zero": "error",
  "no-cond-assign": "error",
  "no-constant-binary-expression": "error",
  "no-constant-condition": "error",
  "no-control-regex": "error",
  "no-debugger": "error",
  "no-delete-var": "error",
  "no-dupe-else-if": "error",
  "no-duplicate-case": "error",
  "no-empty": "error",
  "no-empty-character-class": "error",
  "no-empty-pattern": "error",
  "no-empty-static-block": "error",
  "no-ex-assign": "error",
  "no-extra-boolean-cast": "error",
  "no-fallthrough": "error",
  "no-global-assign": "error",
  "no-invalid-regexp": "error",
  "no-irregular-whitespace": "error",
  "no-loss-of-precision": "error",
  "no-misleading-character-class": "error",
  "no-nonoctal-decimal-escape": "error",
  "no-prototype-builtins": "error",
  "no-regex-spaces": "error",
  "no-self-assign": "error",
  "no-shadow-restricted-names": "error",
  "no-sparse-arrays": "error",
  "no-unassigned-vars": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-optional-chaining": "error",
  "no-unused-labels": "error",
  "no-unused-private-class-members": "error",
  "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
  "no-useless-backreference": "error",
  "no-useless-catch": "error",
  "no-useless-escape": "error",
  // Rethrowing a new error while dropping the caught one destroys the only
  // record of what failed. The rule only inspects `throw new <builtin Error>`:
  // it says nothing about this repo's own error classes, and a selector for
  // those fires mostly on correct code (the message inlines the cause). Their
  // obligation is carried by the class instead: every custom error reachable
  // from a `catch` takes an `options?: ErrorOptions` parameter.
  "preserve-caught-error": "error",
  "require-yield": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
} satisfies DummyRuleMap;

/** What only the compiler would otherwise catch, in a file it does not read. */
const JS_WITHOUT_A_COMPILER = {
  "constructor-super": "error",
  "getter-return": "error",
  "no-class-assign": "error",
  "no-const-assign": "error",
  "no-dupe-class-members": "error",
  "no-dupe-keys": "error",
  "no-func-assign": "error",
  "no-import-assign": "error",
  "no-new-native-nonconstructor": "error",
  "no-obj-calls": "error",
  "no-redeclare": "error",
  "no-setter-return": "error",
  "no-this-before-super": "error",
  "no-unreachable": "error",
  "no-unsafe-negation": "error",
  "no-with": "error",
} satisfies DummyRuleMap;

/** `typescript-eslint`'s `recommended`. */
const RECOMMENDED_TS = {
  "no-array-constructor": "error",
  "no-unused-expressions": "error",
  "no-var": "error",
  "prefer-const": "error",
  "prefer-rest-params": "error",
  "prefer-spread": "error",
  "typescript/ban-ts-comment": "error",
  "typescript/no-duplicate-enum-values": "error",
  "typescript/no-empty-object-type": "error",
  "typescript/no-explicit-any": "error",
  "typescript/no-extra-non-null-assertion": "error",
  "typescript/no-misused-new": "error",
  "typescript/no-namespace": "error",
  "typescript/no-non-null-asserted-optional-chain": "error",
  "typescript/no-require-imports": "error",
  "typescript/no-this-alias": "error",
  "typescript/no-unnecessary-type-constraint": "error",
  "typescript/no-unsafe-declaration-merging": "error",
  "typescript/no-unsafe-function-type": "error",
  "typescript/no-wrapper-object-types": "error",
  "typescript/prefer-as-const": "error",
  "typescript/prefer-namespace-keyword": "error",
  "typescript/triple-slash-reference": "error",
} satisfies DummyRuleMap;

const restrictSyntax = (...bans: RestrictedSyntax[]): DummyRuleMap => ({
  "appstrate/no-restricted-syntax": ["error", ...bans],
});

export default defineConfig({
  // Every rule that runs is named below: a category would let an oxlint bump
  // turn new rules on, or a rename turn one off, without a line changing here.
  categories: { correctness: "off" },
  plugins: ["eslint", "typescript", "react"],
  jsPlugins: ["./scripts/lib/oxlint-plugin.ts"],
  options: {
    typeAware: true,
    // A "warn" is an editor signal, never optional: without this, downgrading
    // every rule to "warn" would print hundreds of findings and exit 0.
    maxWarnings: 0,
    reportUnusedDisableDirectives: "error",
  },
  // `scripts/lint.ts` asserts that these exclude exactly KNOWN_IGNORED.
  ignorePatterns: [
    "**/dist",
    "**/node_modules",
    ".claude/",
    // Generated OpenAPI types — managed by scripts/generate-api-types.ts
    "apps/web/src/api/schema.d.ts",
    // node-postgres, bundled by scripts/vendor-pg.ts
    "scripts/system-packages/*/server/vendor/pg.js",
  ],
  overrides: [
    // One rule set for application source, scripts and root config files alike:
    // several scripts ARE the CI gates, and a gate that is itself unchecked is
    // the weakest link in the chain.
    { files: ALL_TS, rules: { ...RECOMMENDED_JS, ...RECOMMENDED_TS } },
    { files: ALL_JS, rules: { ...RECOMMENDED_JS, ...JS_WITHOUT_A_COMPILER } },
    {
      // `console.*` ban — application source only (AGENTS.md: "No `console.*`:
      // use `@appstrate/core/logger`", and in `apps/cli` the `CommandIO` sink in
      // `src/lib/io.ts`). `scripts/**` print a report to the developer's
      // terminal, which IS their output contract; tests print diagnostics for
      // whoever reads the failure. Both also exist under `src/`, hence the two
      // carve-outs.
      files: ["apps/*/src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}", "sandbox/**/*.ts"],
      excludeFiles: ["**/src/**/scripts/**", "**/src/**/test/**", "sandbox/**/test/**"],
      rules: { "no-console": "error" },
    },
    {
      // Zod 4 regression guard: string formats are top-level functions
      // (z.email(), z.url(), z.uuid()) — the Zod 3 method forms are deprecated.
      // Stays ABOVE the test, CLI and web blocks that re-declare
      // `no-restricted-syntax`, so those win (with the bans re-spread) for the
      // files they cover. The OAuth token ban rides along; tests and the CLI,
      // which own no such write, drop it.
      files: ALL_TS,
      rules: restrictSyntax(...ZOD4_STRING_FORMAT_BANS, ...OAUTH_TOKEN_REVOKED_BANS),
    },
    {
      // Both CLI output guards — the clack funnel and the `process.*.write` ban
      // — over every `apps/cli/src` file exempt from neither.
      //
      // Two overrides rather than one: `excludeFiles` removes a file from the
      // ENTIRE override, so a single one carrying both bans behind the union of
      // the two exemption lists would exempt every `process.*.write` carve-out
      // from the clack funnel too. The two match DISJOINT file sets because a
      // file matched by both would keep only the later one's selectors.
      files: ["apps/cli/src/**/*.ts"],
      excludeFiles: [...new Set([...CLACK_FUNNEL_EXEMPT, ...PROCESS_STREAM_EXEMPT])],
      rules: restrictSyntax(
        ...ZOD4_STRING_FORMAT_BANS,
        ...CLACK_FUNNEL_BANS,
        ...PROCESS_STREAM_BANS,
      ),
    },
    {
      // The clack funnel alone, for the files that own their own stream contract
      // but are not allowed to render prompts and spinners outside `lib/ui.ts`.
      files: PROCESS_STREAM_EXEMPT.filter((file) => !CLACK_FUNNEL_EXEMPT.includes(file)),
      rules: restrictSyntax(...ZOD4_STRING_FORMAT_BANS, ...CLACK_FUNNEL_BANS),
    },
    {
      // Global-stream capture guard. Every package, not just `apps/cli`: they
      // share the one `bun test` process, so a global capture anywhere is a
      // capture of everything. Inject a sink the test owns — `createMemoryIO()`
      // (apps/cli/test/helpers/memory-io.ts) for CLI commands,
      // `_setLogSinkForTesting()` for the sidecar logger.
      files: ["**/test/**/*.ts"],
      rules: restrictSyntax(
        ...ZOD4_STRING_FORMAT_BANS,
        globalIoBan(
          "process.stdout.write",
          "AssignmentExpression > MemberExpression.left[property.name='write'] MemberExpression[property.name='stdout'] Identifier[name='process']",
        ),
        globalIoBan(
          "process.stderr.write",
          "AssignmentExpression > MemberExpression.left[property.name='write'] MemberExpression[property.name='stderr'] Identifier[name='process']",
        ),
        globalIoBan(
          "process.exit",
          "AssignmentExpression > MemberExpression.left[property.name='exit'] Identifier[name='process']",
        ),
        globalIoBan(
          "process.stdout.write",
          "CallExpression[callee.name='spyOn'][arguments.0.object.name='process'][arguments.0.property.name='stdout'][arguments.1.value='write']",
        ),
        globalIoBan(
          "process.stderr.write",
          "CallExpression[callee.name='spyOn'][arguments.0.object.name='process'][arguments.0.property.name='stderr'][arguments.1.value='write']",
        ),
      ),
    },
    {
      files: ["**/test/**/*.{ts,tsx}"],
      rules: {
        // It reports `(query?.options as X).enabled`, which a test may write: an
        // absent value throws, and the throw is the failure.
        "no-unsafe-optional-chaining": "off",
      },
    },
    {
      files: ["**/test/**/*.ts"],
      rules: {
        "typescript/no-explicit-any": "off",
        "typescript/no-require-imports": "off",
        "typescript/no-extra-non-null-assertion": "warn",
        "no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
        "prefer-const": "warn",
      },
    },
    {
      files: ["packages/core/src/**/*.ts", "packages/core/test/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@appstrate/db*",
                  "@appstrate/env*",
                  "@appstrate/connect*",
                  "@appstrate/shared-types*",
                  "@appstrate/emails*",
                  "@appstrate/api*",
                  "@appstrate/web*",
                ],
                message: "core must remain independent — no imports from other workspace packages",
              },
              {
                // Core has no pi-sdk barrel to route through, so the ban is
                // absolute here. See docs/architecture/SUPPLY_CHAIN.md
                group: PI_SDK_BAN.group,
                message:
                  "core must not import the Pi SDK — the agent runner owns that dependency. See docs/architecture/SUPPLY_CHAIN.md",
              },
            ],
          },
        ],
      },
    },
    {
      // Supply-chain guard: the single-vendor Pi SDK (the whole
      // `@earendil-works/pi-*` family) may only be imported through each
      // package's `pi-sdk.ts` barrel (and runner-pi's `pi-model.ts` /
      // `pi-payload.ts`), so swapping or forking it touches a short, known list
      // of files. `packages/afps-runtime/src` is SDK-agnostic and imports zero
      // pi-* symbols, so it has no barrel — the guard keeps it that way.
      // Rationale: docs/architecture/SUPPLY_CHAIN.md
      files: [
        "packages/runner-pi/src/**/*.ts",
        "packages/afps-runtime/src/**/*.ts",
        "apps/cli/src/**/*.ts",
        "apps/api/src/**/*.ts",
        "sandbox/**/*.ts",
      ],
      excludeFiles: [
        "packages/runner-pi/src/pi-sdk.ts",
        // Imports Pi's registry (`providers/all`, ~14 ms to import) and the root
        // pi-ai `calculateCost` / `getSupportedThinkingLevels` off the barrel.
        "packages/runner-pi/src/pi-model.ts",
        // Captures Pi's wire payload (`pi-ai/compat` `streamSimple`) for the
        // model-catalog build and the tests; nothing on the run path imports it.
        "packages/runner-pi/src/pi-payload.ts",
        "apps/cli/src/lib/pi-sdk.ts",
        // The guard protects the PRODUCTION import graph.
        "sandbox/**/test/**/*.ts",
      ],
      rules: { "no-restricted-imports": ["error", { patterns: [PI_SDK_BAN] }] },
    },
    {
      // `apps/api` is the only workspace that depends on better-auth, so the
      // instance-identity guard lives here. It replaces the Pi SDK block above
      // for `apps/api/src/**`, hence PI_SDK_BAN restated. `apps/api/**` so the
      // test trees are covered too: a test that mints a marker from the wrong
      // copy asserts the wrong thing.
      files: ["apps/api/**/*.ts"],
      rules: {
        "no-restricted-imports": ["error", { patterns: [PI_SDK_BAN, BETTER_AUTH_CORE_BAN] }],
      },
    },
    {
      // Two web import guards, in one override because a later one would replace
      // this rule rather than add to it:
      //   1. Auth seam: every Better Auth call funnels through hooks/use-auth.ts
      //      so a page can't bypass the OIDC hosted-login redirect
      //      (`HostedAuthGate` / `useHostedAuthRedirect`).
      //   2. Translated errors: `RAW_ERROR_MESSAGE_BAN`.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: {
        "no-restricted-imports": ["error", { patterns: [AUTH_CLIENT_BAN, RAW_ERROR_MESSAGE_BAN] }],
      },
    },
    {
      // Row actions live in the « … » menu alone (`ROW_ACTION_BANS`).
      files: ["apps/web/src/**/*.tsx"],
      excludeFiles: ["**/test/**", "apps/web/src/components/table-row-actions.tsx"],
      rules: restrictSyntax(
        ...ZOD4_STRING_FORMAT_BANS,
        ...ROW_ACTION_BANS,
        ...SPACING_UTILITY_BANS,
      ),
    },
    {
      // The one sanctioned importer of `auth-client`.
      files: ["apps/web/src/hooks/use-auth.ts"],
      rules: { "no-restricted-imports": ["error", { patterns: [RAW_ERROR_MESSAGE_BAN] }] },
    },
    {
      // Owns the raw-message fallback `RAW_ERROR_MESSAGE_BAN` forbids elsewhere.
      files: ["apps/web/src/lib/mutation-error.ts"],
      rules: { "no-restricted-imports": ["error", { patterns: [AUTH_CLIENT_BAN] }] },
    },
    {
      // Rules of React, and the React Compiler's static rules on top of them:
      // they catch the violations that cause unnecessary re-renders and fragile
      // components, with no runtime harness.
      files: [
        "apps/web/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
        "packages/module-chat/src/ui/**/*.{ts,tsx}",
      ],
      rules: {
        "react/rules-of-hooks": "error",
        "react/exhaustive-deps": "warn",
        "react/error-boundaries": "error",
        "react/globals": "error",
        "react/immutability": "error",
        "react/incompatible-library": "warn",
        "react/preserve-manual-memoization": "error",
        "react/purity": "error",
        "react/refs": "error",
        "react/set-state-in-effect": "error",
        "react/set-state-in-render": "error",
        "react/static-components": "error",
        "react/unsupported-syntax": "warn",
        "react/use-memo": "error",
        "react/void-use-memo": "error",
        "react/only-export-components": [
          "warn",
          {
            allowConstantExport: true,
            // Public shadcn-style helpers exported from component entrypoints.
            allowExportNames: ["badgeVariants", "buttonVariants", "useSidebar"],
          },
        ],
        // Re-render efficiency, which the compiler rules above do not check.
        // `react/no-array-index-key` is omitted: its hits here are controlled
        // inputs and append-only logs, where an index key is correct.
        "react/jsx-no-constructed-context-values": "error",
        "react/no-unstable-nested-components": ["error", { allowAsProps: true }],
        "react/no-object-type-as-default-prop": "error",
      },
    },
    {
      // Type-aware, web only: an `x as T` that does not change the type hides
      // where a value's real type drifted from what the cast claims.
      files: ["apps/web/src/**/*.{ts,tsx}"],
      rules: { "typescript/no-unnecessary-type-assertion": "error" },
    },
    {
      // Type-aware async correctness (backend). Each names a failure this
      // codebase can have:
      //  - `no-floating-promises`  a run reported finished before its work is
      //    done, and a rejection that reaches the process unhandled.
      //  - `no-misused-promises`   an `async` function handed to something that
      //    expects a void return (middleware, a Redis/BullMQ listener) has its
      //    rejection dropped by the caller.
      //  - `await-thenable`        almost always a missing call, or a type that
      //    changed under the caller.
      //
      // Tests are excluded because `await-thenable` is UNSOUND over `bun:test`:
      // `bun-types` declares `expect(p).rejects` matchers as returning `void`,
      // while at runtime they return a promise that MUST be awaited, or the
      // assertion floats and the test passes regardless.
      files: [
        "apps/api/src/**/*.ts",
        "apps/cli/src/**/*.ts",
        "packages/*/src/**/*.ts",
        "sandbox/**/*.ts",
        "scripts/**/*.ts",
      ],
      excludeFiles: ["**/test/**", "**/*.test.ts"],
      rules: {
        "typescript/no-floating-promises": "error",
        "typescript/no-misused-promises": "error",
        "typescript/await-thenable": "error",
      },
    },
    {
      // The shadcn primitives are the registry's own source, kept verbatim so a
      // `shadcn add` diff stays a diff of upstream. Everything the product adds
      // around them lives in `apps/web`, not here.
      files: [
        "packages/ui/src/components/{alert,avatar,badge,breadcrumb,button,carousel,checkbox,collapsible,command,dialog,dropdown-menu,field,input,label,popover,radio-group,scroll-area,select,separator,sheet,sidebar,skeleton,slider,sonner,spinner,switch,table,tabs,textarea,toggle-group,toggle,tooltip}.tsx",
      ],
      rules: {
        "react/purity": "off",
        "react/set-state-in-effect": "off",
        "react/jsx-no-constructed-context-values": "off",
        "react/only-export-components": "off",
      },
    },
  ],
});
