// SPDX-License-Identifier: Apache-2.0

/**
 * Locale integrity guards.
 *
 * The locale JSONs are FLAT dotted-key maps: when `t()` is called with a key
 * that no bundle defines, i18next silently renders the key STRING itself
 * ("list.used_by_agents" showing up in a badge). Nothing — not tsc, not oxlint
 * — catches that, so two such keys shipped to production unnoticed.
 *
 * These tests close the gap with a static scan of the SPA source:
 *   1. `en` and `fr` define exactly the same keys (a missing translation must
 *      be a visible failure, not a silent fallback).
 *   2. Every statically-analysable `t("…")` / `<Trans i18nKey="…">` key
 *      resolves in some namespace.
 *   3. The reverse: every declared key is still referenced by the source. A
 *      key nobody uses is dead weight that survives every refactor because
 *      deleting a component never fails a test.
 *
 * Deliberately conservative — keys built from template literals or a variable
 * cannot be resolved statically and are skipped (guard 2) or shielded by the
 * dynamic-prefix allow-list (guard 3) rather than guessed at.
 */

import { describe, it, expect } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";
import { CREDENTIAL_DEATH_CAUSES } from "@appstrate/core/sidecar-types";
import { runStatusValues } from "@appstrate/core/run-status";
import type { ScheduleWireDto } from "@appstrate/shared-types";
import { ARTIFACT_FAILURE_CODES, artifactFailureCodeKey } from "../../components/run-artifacts.ts";

/**
 * These three guards read every source file of three workspaces on each run.
 * Under the default 5 s that is comfortable on an idle machine and a coin
 * flip on a loaded one (a cold page cache, or a second `bun test` running
 * beside this one), which makes them fail for a reason that has nothing to do
 * with the locales. The budget is deliberately far above the measured cost.
 */
const SCAN_TIMEOUT_MS = 30_000;

const LOCALES_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const WEB_SRC = dirname(LOCALES_DIR);
const REPO_ROOT = dirname(dirname(dirname(WEB_SRC)));

/**
 * Every tree whose code resolves against these bundles. `module-chat`'s UI is
 * in the list because it renders inside the SPA and reads `chat.json` through
 * the host-injected `t` (see its `runtime-context.ts`) — its keys live here,
 * so both guards must see its call sites or they mis-report in both
 * directions (unresolvable keys missed, live keys reported dead). `packages/ui`
 * joined for the same reason: `buildGenerationLabels()` names the whole
 * `models.generation.*` family in `model-generation-labels.ts`, on behalf of
 * both surfaces that render `ModelGenerationControls`.
 */
const SOURCE_ROOTS = [
  WEB_SRC,
  join(REPO_ROOT, "packages/module-chat/src/ui"),
  join(REPO_ROOT, "packages/ui/src"),
];

function loadNamespaces(lang: string): Map<string, Record<string, string>> {
  const dir = join(LOCALES_DIR, lang);
  const out = new Map<string, Record<string, string>>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    out.set(
      file.replace(/\.json$/, ""),
      JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, string>,
    );
  }
  return out;
}

const en = loadNamespaces("en");
const fr = loadNamespaces("fr");

describe("locale bundles", () => {
  it("declares the same namespaces in en and fr", () => {
    expect([...fr.keys()].sort()).toEqual([...en.keys()].sort());
  });

  for (const [ns, enKeys] of en) {
    it(`declares the same keys in en and fr for the "${ns}" namespace`, () => {
      const frKeys = fr.get(ns) ?? {};
      expect(Object.keys(frKeys).sort()).toEqual(Object.keys(enKeys).sort());
    });
  }
});

/** Every key of every namespace. */
const allKeys = new Set<string>();
for (const keys of en.values()) for (const k of Object.keys(keys)) allKeys.add(k);

/**
 * The ONLY suffixes i18next appends to a lookup key on its own. Matching any
 * `key_*` member instead would make the guard blind by accident: the bundles
 * are full of snake_case leaves (`filter.agent_output`,
 * `integration.auth.type.api_key`, `run.connSource.member_pin`), so a typo'd
 * `t("filter.agent")` would resolve against `filter.agent_output` and ship a
 * raw key string to the UI. The `_context` form is accepted for the one context the
 * bundles use, a package's type (`t(key, { context: "integration" })`), and only by the
 * dead-key guard: a variant is live while its base key is called with a `context` option.
 */
const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;
const CONTEXT_SUFFIX = /_integration$/;

/** Bases of the declared plural families, e.g. `connections.reusedByCount`. */
const pluralBases = new Set<string>();
for (const k of allKeys) if (PLURAL_SUFFIX.test(k)) pluralBases.add(k.replace(PLURAL_SUFFIX, ""));

/** i18next resolves `key` verbatim, or via its plural family. */
function isDeclared(key: string): boolean {
  return allKeys.has(key) || pluralBases.has(key);
}

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === "locales") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, acc);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) acc.push(path);
  }
  return acc;
}

/**
 * The API's session-less popups read `common.json` too (`apps/api/src/lib/popup-i18n.ts`): their
 * call sites name `connectPopup.*` and `apiError.*` keys the SPA never references.
 */
const API_POPUP_SOURCES = [
  join(REPO_ROOT, "apps/api/src/lib/oauth-popup-html.ts"),
  join(REPO_ROOT, "apps/api/src/routes/integrations.ts"),
];

const SOURCES = [...SOURCE_ROOTS.flatMap((root) => sourceFiles(root)), ...API_POPUP_SOURCES];

/** `t("key"` / `t('key'` / `t(`key`` — the opening quote must follow `t(`. */
const T_CALL = /\bt\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
/** `<Trans i18nKey="key">` — a second call site the `t(` regex cannot see. */
const TRANS_KEY =
  /\bi18nKey\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(["'`])((?:\\.|(?!\3)[^\\])*)\3\s*\})/g;

/** A leading `namespace:` prefix is not part of the stored key. */
function stripNamespace(literal: string): string {
  const prefixed = /^([\w-]+):(.+)$/.exec(literal);
  return prefixed && en.has(prefixed[1]!) ? prefixed[2]! : literal;
}

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

describe("t() keys", () => {
  it(
    "all resolve to a declared locale key",
    () => {
      const missing: string[] = [];

      for (const file of SOURCES) {
        const src = readFileSync(file, "utf8");
        for (const [pattern, quoteAt, literalAt] of [
          [T_CALL, 1, 2],
          [TRANS_KEY, 3, -1],
        ] as const) {
          pattern.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = pattern.exec(src))) {
            const literal =
              literalAt >= 0 ? match[literalAt]! : (match[1] ?? match[2] ?? match[4] ?? "");
            const quote = match[quoteAt];
            // Template literal with an interpolation — not statically resolvable.
            if (quote === "`" && literal.includes("${")) continue;
            if (literal === "") continue;

            if (isDeclared(stripNamespace(literal))) continue;
            missing.push(`${relative(REPO_ROOT, file)}:${lineOf(src, match.index)} → "${literal}"`);
          }
        }
      }

      expect(missing).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );

  /**
   * A key carried by a data field (`{ labelKey: "schedule.timezone" }`) reaches `t()` through a
   * variable, which the scan above cannot follow: a locale merge that removes it leaves the
   * key string on screen. Only fields named like a label are read, so `queryKey` and friends
   * are never mistaken for one.
   */
  it(
    "named by a label-like field all resolve to a declared locale key",
    () => {
      const FIELD =
        /\b(?:label|title|description|hint|message|placeholder|empty|text|tooltip|heading)Key\s*:\s*(["'])([A-Za-z][\w-]*(?::[\w-]+)?(?:\.[\w-]+)+)\1/g;
      const missing: string[] = [];
      for (const file of SOURCES) {
        const src = readFileSync(file, "utf8");
        FIELD.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = FIELD.exec(src))) {
          if (isDeclared(stripNamespace(match[2]!))) continue;
          missing.push(`${relative(REPO_ROOT, file)}:${lineOf(src, match.index)} → "${match[2]}"`);
        }
      }
      expect(missing).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );

  /**
   * Declared somewhere is not enough: `useTranslation(["settings", "agents"])`
   * looks a bare key up in `settings`, then in the `common` fallback, and
   * nowhere else. A key that lives in `agents` renders as its own string
   * ("schedule.unnamed" in a schedule list). The namespace a call reads is the
   * nearest `useTranslation` above it, unless the call names one (`{ ns }`,
   * `ns:key`). The SPA's own tree only: the chat module's `t` is injected.
   */
  it(
    "resolve in the namespace the call reads",
    () => {
      const HOOK = /\buseTranslation\(\s*(\[[^\]]*\]|["'][^"']+["'])?/g;
      const CALL = /\bt\(\s*"([\w.-]+)"\s*(,\s*\{[^)]*\})?\)/g;
      const has = (ns: string, key: string) => {
        const keys = en.get(ns) ?? {};
        return key in keys || `${key}_one` in keys || `${key}_other` in keys;
      };
      const wrong: string[] = [];

      for (const file of SOURCES.filter((f) => f.startsWith(WEB_SRC))) {
        const src = readFileSync(file, "utf8");
        const hooks = [...src.matchAll(HOOK)].map((m) => ({
          at: m.index,
          ns: m[1] ? (/["']([^"']+)["']/.exec(m[1])?.[1] ?? "common") : "common",
        }));
        if (hooks.length === 0) continue;
        for (const call of src.matchAll(CALL)) {
          const key = call[1]!;
          const named = /\bns:\s*["']([^"']+)["']/.exec(call[2] ?? "")?.[1];
          const hook = [...hooks].reverse().find((h) => h.at < call.index) ?? hooks[0]!;
          const ns = named ?? hook.ns;
          if (has(ns, key) || has("common", key) || !isDeclared(key)) continue;
          wrong.push(
            `${relative(REPO_ROOT, file)}:${lineOf(src, call.index)} → "${key}" read in ${ns}`,
          );
        }
      }

      expect(wrong).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );
});

/**
 * Keys assembled at runtime (`t(`status.${status}`)`) have no literal call
 * site, so the reverse guard cannot see them. Each entry below is a prefix
 * under which a REAL interpolation site exists — the comment names it. This
 * is the one list that must be justified per line: widening it to silence a
 * failure is how a dead-key guard becomes decorative. A generic head is
 * qualified with its namespace (`files:type.`) so it shields that namespace
 * alone. Kept alphabetical.
 */
const DYNAMIC_KEY_PREFIXES = [
  "agentEditor.integrations.apiAccess.", // components/agent-editor/api-access-field.tsx — one per mode and per problem
  "agentEditor.integrations.appstrateTools.tool.", // components/agent-editor/appstrate-tools-field.tsx — one per Appstrate tool
  "apiError.", // lib/mutation-error.ts — refusalMessage(), one key per server refusal code
  "chat:skills.load.live.", // packages/module-chat/src/ui/skill-load.tsx — one live line per load state
  "chat:skills.state.refused.", // packages/module-chat/src/ui/skills-picker.tsx — one per refusal
  "chat:tool.name.", // packages/ui/src/transcript/tool-presentation.ts — showCall(), one per MCP tool
  "chat:tool.tag.", // packages/ui/src/transcript/tool-presentation.ts — showCall(), one per OpenAPI tag (tied to the catalog by apps/api mcp presentation.test.ts)
  "chat:tool.verb.", // packages/ui/src/transcript/tool-presentation.ts — showCall(), one per HTTP method
  "chat:transcript.error_category.", // packages/ui/src/transcript/transcript-rows.ts — stepText(), one per model error category
  "chat:transcript.role.", // packages/ui/src/transcript/message-block.tsx — t(`transcript.role.${role}`)
  "common:status.", // components/status-badge.tsx, packages/ui + module-chat run lines — one per run status
  "settings:creation.chat.draft.", // lib/creation-handoff.ts — buildChatCreationDraft(), one per package type
  "settings:creation.title.", // components/creation-handoff-modal.tsx — one per package type
  "files:type.", // components/document-columns.tsx, components/file-artifact.tsx — t(`type.${mimeKind(…)}`)
  "agents:integrationEditor.discover.warning.", // components/integration-editor/discovery-warnings.tsx — one key per warning code
  "agents:serverRead.blocked.", // components/integration-editor/server-read-control.tsx — one per block reason
  "agents:serverRead.blockedIn.", // components/integration-editor/server-read-control.tsx — the reasons naming the space
  "integration.admin.default.connection.", // components/integration-detail/integration-default-section.tsx — forced / default
  "integration.admin.usage.", // components/integration-detail/integration-default-section.tsx — t(`integration.admin.usage.${mode}Help`)
  "integration.auth.type.", // components/integration-connect/connection-picker-modal.tsx
  "integration.connect.fields.", // components/integration-connect/credential-fields.tsx
  "integration.connect.handoff.", // components/integration-connect/handoff-steps.tsx — stepLabel()/stepNote()
  "integration.structure.type.", // components/package-detail/integration-structure.tsx
  "integrations.source.", // components/integration-source-label.tsx — one per source_kind
  "log.kind.", // components/run-detail/run-execution-view.tsx — t(`log.kind.${value}`), one per TRANSCRIPT_FILTERS
  "models.generation.levels.", // packages/ui — model-generation-labels.ts buildGenerationLabels()
  "notifications.credentialCause.", // lib/notification-row.ts — one per credential_needs_reconnection cause
  "oauthClients.scopeLabels.", // modules/oidc/components/oauth-client-form-modal.tsx
  "oauthClients.signupRoleOption.", // modules/oidc/components/oauth-client-form-modal.tsx
  "orgRolesGuide.access.", // pages/org-settings/org-roles.tsx — space reach per org role
  "orgRolesGuide.can.", // pages/org-settings/org-roles.tsx — one key per capability row
  "orgSettings.roleHint.", // components/org-invitation-form.tsx + OAuth signup form
  "packages.type.", // components/package-detail/use-package-actions.tsx, pages/package-index.tsx, hooks/use-package-list-crumb.ts
  "permissions.label.", // lib/permission-labels.ts — permissionLabel()
  "permissions.resource.", // lib/permission-labels.ts — permissionResourceLabel()
  "purpose.", // components/document-columns.tsx — t(`purpose.${doc.purpose}`)
  "roles.preset.", // hooks/use-roles.ts spaceRoleLabel() (also reached by lib/personal-space-role.ts followLabel()), pages/workspace-settings/general.tsx
  "roles.presetDesc.", // hooks/use-roles.ts — spaceRoleDescription()
  "run.artifacts.code.", // components/run-artifacts.ts — artifactFailureCodeKey()
  "run.connSource.", // lib/run-connections.ts — connectionSourceKey()
  "run.connSourceOrganization.", // lib/run-connections.ts — connectionSourceKey()
  "run.triggerType.", // components/run-trigger.tsx + run-detail/run-snapshot-inspector.tsx
  "schedule.disabledReason.", // components/schedule-status-badge.tsx, pages/schedule-detail.tsx
  "spaceMembers.source.", // components/space-seat-columns.tsx
  "spaces.visibility.", // pages/workspace-settings/general.tsx — t(`spaces.visibility.${value}`)
  "spaces.visibilityDesc.", // pages/workspace-settings/general.tsx — t(`spaces.visibilityDesc.${value}`)
  "switcher.role.", // components/org-switcher.tsx — t(`switcher.role.${org.role}`)
  "validation.schema.", // hooks/use-schema-form-labels.ts — one key per JSON Schema keyword
  "viewAs.stopped.", // components/view-as-banner.tsx — t(`viewAs.stopped.${code}`)
];

/**
 * A key counts as referenced when it appears in the source as the head of a
 * string literal, optionally namespace-prefixed. Scanning only `t("…")` would
 * be far too narrow: most keys reach `t()` indirectly — through a lookup map
 * (`billing.tsx` `past_due: "billing.statusPastDue"`), a `labelKey` prop, or a
 * helper's `return "invite.expired"` — and flagging those 100+ keys as dead
 * would make the guard useless on its first run.
 */
const SOURCE_BLOB = SOURCES.map((f) => readFileSync(f, "utf8")).join("\n");

function isReferenced(key: string): boolean {
  for (const quote of ['"', "'", "`"]) {
    // The whole literal, closing quote included: `"detail.open` is no
    // reference to `detail.open` when it is the head of `"detail.openRuns"`.
    if (SOURCE_BLOB.includes(quote + key + quote)) return true;
    for (const ns of en.keys())
      if (SOURCE_BLOB.includes(`${quote}${ns}:${key}${quote}`)) return true;
  }
  return false;
}

const SOURCE_TEXTS = SOURCES.map((f) => readFileSync(f, "utf8"));

/** Whether some `t("base", { …context… })` call exists: the only way a `_integration` variant resolves. */
function isCalledWithContext(base: string): boolean {
  const keyForms = ["", ...[...en.keys()].map((k) => `${k}:`)].map((ns) => ns + base);
  return SOURCE_TEXTS.some((src) =>
    ['"', "'", "`"].some((quote) =>
      keyForms.some((form) => {
        const literal = quote + form + quote;
        let at = src.indexOf(literal);
        while (at !== -1) {
          const after = src.slice(at + literal.length, at + literal.length + 200);
          if (/^\s*,\s*\{[^}]*\bcontext\b/.test(after)) return true;
          // `t("key", options)` with `const options = { …context… }` in the same file.
          const named = /^\s*,\s*(\w+)\s*\)/.exec(after)?.[1];
          if (named && new RegExp(`\\b${named}\\s*=\\s*\\{[^}]*\\bcontext\\b`).test(src))
            return true;
          at = src.indexOf(literal, at + 1);
        }
        return false;
      }),
    ),
  );
}

/** An entry's optional `namespace:` qualifier, and the key head it shields. */
function parsePrefix(entry: string): { ns: string | null; head: string } {
  const qualified = /^([\w-]+):(.+)$/.exec(entry);
  return qualified ? { ns: qualified[1]!, head: qualified[2]! } : { ns: null, head: entry };
}

function isShielded(ns: string, key: string): boolean {
  return DYNAMIC_KEY_PREFIXES.map(parsePrefix).some(
    (prefix) => (prefix.ns === null || prefix.ns === ns) && key.startsWith(prefix.head),
  );
}

describe("declared keys", () => {
  // Scans every key against the whole source blob, so it grows with the app;
  // past ~1000 keys it no longer fits the 5s default on a cold run.
  it(
    "are all still referenced by the source",
    () => {
      // The guard the other direction lacks: deleting the last call site of a
      // key leaves the translation behind in both bundles, and nothing notices.
      const orphans = [...en]
        .flatMap(([ns, keys]) => Object.keys(keys).map((key) => ({ ns, key })))
        .filter(({ ns, key }) => !isShielded(ns, key))
        .filter(({ key }) => {
          const unplural = key.replace(PLURAL_SUFFIX, "");
          const base = unplural.replace(CONTEXT_SUFFIX, "");
          const contextVariant = base !== unplural;
          return (
            !isReferenced(key) &&
            !isReferenced(unplural) &&
            !(contextVariant && isCalledWithContext(base))
          );
        })
        .map(({ ns, key }) => `${ns}:${key}`)
        .sort();

      expect(orphans).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );

  it(
    "keep every dynamic-prefix exemption backed by a real interpolation site",
    () => {
      // An exemption is only legitimate while the code it excuses exists. This
      // is what stops the allow-list from being widened to silence a failure:
      // an invented prefix has no `` `prefix.${…}` `` anywhere and fails here.
      const unjustified = DYNAMIC_KEY_PREFIXES.filter((entry) => {
        const escaped = parsePrefix(entry).head.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // Optional `namespace:` — some sites interpolate `settings:foo.${x}`.
        return !new RegExp("`(?:[\\w-]+:)?" + escaped + "\\$\\{").test(SOURCE_BLOB);
      });

      expect(unjustified).toEqual([]);
    },
    SCAN_TIMEOUT_MS,
  );
});

describe("schedule disabled reasons", () => {
  it("each have a sentence", () => {
    // A Record, so a reason added to the enum without an entry here fails the typecheck.
    const reasons = Object.keys({
      actor_invalid: true,
      actor_left_org: true,
      connection_deleted: true,
      connection_unshared: true,
      connection_out_of_client_reach: true,
      connection_set_unnamed: true,
      connection_choice_invalid: true,
      package_removed: true,
    } satisfies Record<NonNullable<ScheduleWireDto["disabled_reason"]>, true>);

    expect(reasons.filter((reason) => !allKeys.has(`schedule.disabledReason.${reason}`))).toEqual(
      [],
    );
  });
});

describe("run statuses", () => {
  it("each have a label in en and fr", () => {
    for (const bundle of [en, fr]) {
      const common = bundle.get("common")!;
      for (const status of runStatusValues) expect(common[`status.${status}`]).toBeTruthy();
    }
  });
});

describe("credential death causes", () => {
  it("each have a sentence in en and fr", () => {
    for (const bundle of [en, fr]) {
      const common = bundle.get("common")!;
      for (const cause of CREDENTIAL_DEATH_CAUSES) {
        expect(common[`notifications.credentialCause.${cause}`]).toBeTruthy();
      }
    }
  });
});

describe("artifact failure codes", () => {
  it("each have a sentence in en and fr", () => {
    for (const bundle of [en, fr]) {
      const agents = bundle.get("agents")!;
      for (const code of ARTIFACT_FAILURE_CODES) {
        expect(agents[artifactFailureCodeKey(code)]).toBeTruthy();
      }
    }
  });
});
