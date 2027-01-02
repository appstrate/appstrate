// SPDX-License-Identifier: Apache-2.0

/**
 * Refusal codes ↔ locale files.
 *
 * What this suite can see of the API's codes (`scripts/lib/refusal-codes.ts`), and no more:
 *   - the literal ones — `code: "…"`, `conflict("…")`, `gone("…")`,
 *     `new GithubImportError("…")`, `new PackageZipError("…")` — read from the API SOURCE, plus
 *     the `error: "UPPER"` of the modules that build a connection-test result;
 *   - the four closed unions an error class or a validator forwards, each written out as a
 *     `Record<Union, true>` so a member added to the type fails the typecheck;
 *   - Better Auth's, checked against the installed package's own table;
 *   - the OAuth callback refusals a social sign-in or link page shows (`SOCIAL_AUTH_ERROR_CODES`,
 *     read back from `?error=`: Better Auth's, the provider's `access_denied`, the signup gate's).
 * A code assembled any other way (a ternary, a lookup table, a third-party module) is invisible
 * unless it is named in `EMITTED_OUT_OF_SIGHT`: the guard narrows the gap, it does not close it.
 *
 * Forward (strict): a visible code with no sentence fails, unless `NOT_SURFACED` exempts it with
 * the reason. Reverse (best-effort, bounded by what is visible): a sentence or a mapped key that
 * matches no known code fails.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { BASE_ERROR_CODES } from "better-auth";
import i18n, { i18nReady } from "../../i18n.ts";
import { toApiError } from "../../api/client.ts";
import { ApiError } from "../../api/errors.ts";
import { errorField, errorMessage, refusalMessage, REFUSAL_ERROR_KEYS } from "../mutation-error.ts";
import { SOCIAL_AUTH_ERROR_CODES } from "../social-auth.ts";
import fr from "../../locales/fr/common.json";
import en from "../../locales/en/common.json";
import agentsFr from "../../locales/fr/agents.json";
import {
  EMITTED_OUT_OF_SIGHT,
  FORWARDED,
  literalCodes,
} from "../../../../../scripts/lib/refusal-codes.ts";

await i18nReady;

// The i18n instance is shared by every suite of the run, and they expect French.
afterAll(async () => {
  await i18n.changeLanguage("fr");
});

/** Better Auth's own codes the sign-in, sign-up, password and account forms can meet. */
const BETTER_AUTH_CODES = [
  "INVALID_EMAIL_OR_PASSWORD",
  "INVALID_PASSWORD",
  "INVALID_EMAIL",
  "USER_ALREADY_EXISTS",
  "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL",
  "EMAIL_NOT_VERIFIED",
  "PASSWORD_TOO_SHORT",
  "PASSWORD_TOO_LONG",
  "USER_NOT_FOUND",
  "INVALID_TOKEN",
  "TOKEN_EXPIRED",
  "SESSION_EXPIRED",
  "FAILED_TO_UNLINK_LAST_ACCOUNT",
  "SOCIAL_ACCOUNT_ALREADY_LINKED",
  "CREDENTIAL_ACCOUNT_NOT_FOUND",
];

/** Codes that never reach a sentence in the dashboard, by reason. */
const NOT_SURFACED = new Set([
  // Not a problem code: a Zod issue code, and the `/health` readiness states.
  "custom",
  "starting",
  "shutting_down",
  // A realtime stream's refusal: the dashboard's streams reconnect after `Retry-After`, silently.
  "too_many_streams",
  // RFC 8628 device-flow / token-endpoint answers, read by the CLI. (`access_denied` is one too,
  // but also a provider's answer to a declined consent that a social sign-in page shows: it is in
  // `SOCIAL_AUTH_ERROR_CODES`, with a sentence.)
  "authorization_pending",
  "expired_token",
  "invalid_grant",
  "server_error",
  "slow_down",
  // Runner, sidecar and credential-proxy protocol: the caller is a container, not a person.
  "connect_run_no_refresh",
  "connection_not_in_run",
  "integration_auth_undeclared",
  "integration_connection_needs_reconnection",
  "invalid_signature",
  "invalid_timestamp",
  "message_replayed",
  "missing_signature_headers",
  "oauth_connection_needs_reconnection",
  "remote_binds_one_connection",
  "run_agent_deleted",
  "run_definition_gone",
  "run_not_running",
  "run_sink_closed",
  "run_sink_expired",
  "timestamp_out_of_tolerance",
  "usage_context_required",
  // Refusals of `start_run` and `cancel_run`, and of the inline run a loop asks the API for: a run's
  // or a chat message's model reads them, never a person.
  "run_tree_actor_missing",
  "run_tree_api_access_not_held",
  "run_tree_cap_reached",
  "run_tree_connection_not_held",
  "run_tree_deadline_passed",
  "run_tree_integration_not_held",
  "run_tree_no_sandbox_to_share",
  "run_tree_not_descendant",
  "run_tree_parent_ended",
  "run_tree_parent_not_hosted",
  "run_tree_rate_limited",
  "run_tree_sandbox_mismatch",
  "run_tree_skill_not_held",
  "run_tree_tool_not_held",
  "run_tree_version_mismatch",
  // A refusal of `continue_run`, which the tool answers to the chat's model (`run-tools.ts`).
  "invalid_argument",
  // Request headers only an API client sets (Idempotency-Key, Appstrate-Version, Appstrate-User).
  "header_not_allowed",
  "idempotency_conflict",
  "idempotency_in_progress",
  "idempotency_not_supported",
  "invalid_api_version",
  "invalid_end_user",
  "invalid_end_user_id",
  "invalid_idempotency_key",
  "unsupported_api_version",
  // Answered by the server-rendered OIDC pages, which carry their own copy.
  "login_link_expired",
  "oidc_realm_unresolved",
  "signup_configuration_invalid",
  // A space client's social sign-in: the hosted page shows its own alert, the callback redirects
  // to the login page, whose banner words it (`mapLoginErrorCode`).
  "social_provider_not_configured",
  // Launch warnings, never a refusal: `lib/launch-warnings.ts` words the toast.
  "integration_unbound",
  "integration_served_without_connection",
  // Warnings of integration discovery and server sync (`POST /api/integrations/discover`,
  // `POST /api/integrations/{packageId}/discover`), never a refusal: `agents.json` words them
  // under `integrationEditor.discover.warning.*`.
  "manual_client_required",
  "authorization_server_blocked",
  "authorization_server_iss_unsupported",
  "instructions_truncated",
  "authentication_not_detected",
  "authentication_from_metadata",
  // Refusals of a chat turn, worded by the chat's turn errors (`chat:turn.error.*`).
  "agent_launch_not_held",
  "chat_turn_scope_changed",
  "no_enabled_model",
  // A refused role preview ends the preview with its own copy (`viewAs.stopped.<code>`).
  "invalid_view_as",
  "view_as_forbidden",
  "view_as_not_found",
  "view_as_unsupported",
]);

const literal = await literalCodes();
const emitted = new Set([
  ...literal,
  ...[...FORWARDED, ...BETTER_AUTH_CODES, ...EMITTED_OUT_OF_SIGHT, ...SOCIAL_AUTH_ERROR_CODES].map(
    (c) => c.toLowerCase(),
  ),
]);

/** A problem body as the client receives it, turned into the error the SPA handles. */
async function problem(body: Record<string, unknown>): Promise<Error> {
  return toApiError(
    new Response(JSON.stringify(body), {
      status: typeof body.status === "number" ? body.status : 400,
      headers: { "content-type": "application/problem+json" },
    }),
  );
}

describe("API refusal codes ↔ locale files", () => {
  it("finds the API's codes (the scan is not silently empty)", () => {
    expect(literal.size).toBeGreaterThan(150);
    expect(literal.has("slug_taken")).toBe(true);
    expect(literal.has("space_has_active_runs")).toBe(true);
    expect(literal.has("repo_too_large")).toBe(true);
  });

  // French only: `fr` is the fallback language, so an English pass would resolve the same keys;
  // the parity test below is what holds `en`.
  it("translates every surfaced code", async () => {
    await i18n.changeLanguage("fr");
    const untranslated = [...emitted]
      .filter((code) => !NOT_SURFACED.has(code))
      .filter((code) => refusalMessage({ code }) === null)
      .sort();
    expect(untranslated).toEqual([]);
  });

  it("maps only emitted codes to sentences the agents bundle has", () => {
    const mapped = Object.entries(REFUSAL_ERROR_KEYS);
    expect(mapped.filter(([code]) => !emitted.has(code)).map(([code]) => code)).toEqual([]);
    expect(mapped.filter(([, key]) => !(key in agentsFr)).map(([, key]) => key)).toEqual([]);
  });

  it("keeps no exemption for a code the API stopped emitting", () => {
    expect([...NOT_SURFACED].filter((code) => !emitted.has(code))).toEqual([]);
  });

  it("keeps no sentence for a code nothing emits", () => {
    const orphans = Object.keys(fr)
      .filter((key) => key.startsWith("apiError."))
      // `<code>_nofield` is the same code's sentence for a refusal that names no field.
      .map((key) => key.slice("apiError.".length).replace(/_nofield$/, ""))
      .filter((code) => !emitted.has(code))
      .sort();
    expect(orphans).toEqual([]);
  });

  it("lists only Better Auth codes the installed package defines", () => {
    const defined = new Set(Object.keys(BASE_ERROR_CODES));
    expect(BETTER_AUTH_CODES.filter((code) => !defined.has(code))).toEqual([]);
  });

  it("carries the same apiError.* keys in both locales", () => {
    const keys = (bundle: Record<string, string>) =>
      Object.keys(bundle)
        .filter((k) => k.startsWith("apiError."))
        .sort();
    expect(keys(en)).toEqual(keys(fr));
  });
});

describe("errorMessage", () => {
  it("names a refusal by its code", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({ code: "slug_taken", detail: "Slug 'acme' is already in use" });
    expect(errorMessage(err)).toBe(fr["apiError.slug_taken"]);
  });

  it("says in a whole sentence that the run to continue ran another version", async () => {
    const err = await problem({
      code: "previous_run_version_mismatch",
      detail: "Run 'run_1' ran another version of '@acme/reporter' than this launch",
    });
    for (const [language, sentence] of [
      ["en", "The run to continue executed another version of the agent. Launch a new run."],
      ["fr", "Le run à poursuivre a exécuté une autre version de l'agent. Lancez un nouveau run."],
    ] as const) {
      await i18n.changeLanguage(language);
      expect(errorMessage(err)).toBe(sentence);
    }
  });

  it("says a 403 in one sentence of ours, in both languages, without the server's English", async () => {
    const err = await problem({
      code: "forbidden",
      status: 403,
      detail: "Insufficient permissions: members:invite required",
    });
    await i18n.changeLanguage("fr");
    expect(errorMessage(err)).toBe(
      "Vous n'avez pas les droits nécessaires pour cette action. Vos droits sont détaillés dans Paramètres › Moi ici › Mon accès.",
    );
    await i18n.changeLanguage("en");
    expect(errorMessage(err)).toBe(
      "You do not have permission to do this. Your rights are listed in Settings › Me here › My access.",
    );
    await i18n.changeLanguage("fr");
  });

  it("says what to change for an undeclared connection choice, not the server's English", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({
      code: "validation_failed",
      detail: "connection_overrides.@acme/crm: …",
      errors: [
        {
          field: "connection_overrides.@acme/crm",
          code: "undeclared_connection_override",
          message: "@acme/crm is not an integration this agent declares",
        },
      ],
    });
    expect(errorMessage(err)).toBe(agentsFr["error.connectionOverridesRefused"]);
    expect(errorField(err)).toBe("connection_overrides.@acme/crm");
    const dependency = await problem({
      code: "validation_failed",
      detail: "dependency_overrides.@acme/skill: …",
      errors: [
        {
          field: "dependency_overrides.@acme/skill",
          code: "undeclared_dependency_override",
          message: "@acme/skill is not a skill or integration this agent declares",
        },
      ],
    });
    expect(errorMessage(dependency)).toBe(agentsFr["error.dependencyOverridesRefused"]);
  });

  it("says which pin or default holds a connection, from the 409's extension members", async () => {
    await i18n.changeLanguage("fr");
    const pinned = (members: Record<string, unknown>) =>
      problem({ code: "connection_pinned", status: 409, detail: "pinned", ...members });
    const cases = [
      [
        { layer: "admin_pin", level: "space", agent_package_id: "@acme/a" },
        "error.connectionPinnedSpacePin",
      ],
      [
        { layer: "org_default", level: "space", spaceId: "spc_a" },
        "error.connectionPinnedSpaceDefault",
      ],
      [{ layer: "admin_pin", level: "organization" }, "error.connectionPinnedOrgPin"],
      [{ layer: "org_default", level: "organization" }, "error.connectionPinnedOrgDefault"],
      // A body without the members keeps the generic sentence.
      [{}, "error.connectionPinned"],
    ] as const;
    for (const [members, key] of cases) {
      expect(errorMessage(await pinned(members))).toBe(agentsFr[key]);
    }
  });

  it("words a 'no connection' override on a required integration as the pin's refusal", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({
      code: "validation_failed",
      detail: "connection_overrides.@acme/crm: …",
      errors: [
        {
          field: "connection_overrides.@acme/crm",
          code: "required_integration_unbound",
          message: "The agent marks @acme/crm `required`, so its set cannot be empty",
        },
      ],
    });
    expect(errorMessage(err)).toBe(agentsFr["error.requiredIntegrationUnbound"]);
    expect(errorField(err)).toBe("connection_overrides.@acme/crm");
  });

  it("names the field of a validation failure, keeps its reason and counts the rest", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({
      code: "validation_failed",
      detail: "manifest.source.remote.url: Invalid URL (+2 more)",
      errors: [
        { field: "manifest.source.remote.url", code: "invalid_format", message: "Invalid URL" },
        { field: "manifest.auths", code: "invalid_value", message: "MUST declare one auth" },
        { field: "manifest.name", code: "required", message: "Required" },
      ],
    });
    expect(errorMessage(err)).toBe(
      "Champ « manifest.source.remote.url » : format invalide (Invalid URL) (+2 autres erreurs)",
    );
    expect(errorField(err)).toBe("manifest.source.remote.url");
  });

  it("drops the field clause of a code emitted without a field", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({
      code: "invalid_manifest",
      detail: "manifest.json is not valid JSON",
    });
    expect(errorMessage(err)).toBe("Manifeste invalide : manifest.json is not valid JSON");
    expect(errorMessage(err)).not.toContain("«");
  });

  it("shows a launch parameter under the name the user typed, without the wire prefix", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({
      code: "validation_failed",
      detail: "input.age: must be number",
      errors: [{ field: "input.age", code: "invalid_input", message: "must be number" }],
    });
    expect(errorMessage(err)).toBe("Paramètres invalides, champ « age » : must be number");
  });

  it("says that a conversation's agent takes no message, not the server's English", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({
      code: "agent_takes_no_message",
      detail: "Agent '@acme/x' takes no message in this space at the version launched",
      param: "agent_conversation_id",
    });
    expect(errorMessage(err)).toBe(fr["apiError.agent_takes_no_message"]);
    // Another refusal of the same field is not said in its words.
    const other = await problem({
      code: "invalid_request",
      detail: "Run 'run_1' takes no messages from you",
      param: "agent_conversation_id",
    });
    expect(errorMessage(other)).not.toBe(errorMessage(err));
  });

  it("says how to launch when a file of the launch cannot be reached, wherever it is named", async () => {
    const notFound = (detail: string, param?: string) =>
      problem({ code: "not_found", status: 404, detail, param });
    for (const [language, sentence] of [
      [
        "en",
        "A file no longer exists, or belongs to somebody else. Launch without it, or with your own.",
      ],
      [
        "fr",
        "Un fichier n'existe plus, ou appartient à quelqu'un d'autre. Lancez sans lui, ou avec le vôtre.",
      ],
    ] as const) {
      await i18n.changeLanguage(language);
      for (const param of ["message.files", "input.facture"]) {
        expect(errorMessage(await notFound("File 'file_1' not found", param))).toBe(sentence);
      }
    }
    for (const param of [undefined, "agent_conversation_id"]) {
      expect(errorMessage(await notFound("Run not found", param))).toBe(
        "Introuvable : Run not found",
      );
    }
  });

  it("falls back to the generic sentence for a failure that says nothing", async () => {
    await i18n.changeLanguage("fr");
    expect(errorMessage(new ApiError("", "", 0))).toBe(fr["error.generic"]);
    expect(errorMessage(new Error(""))).toBe(fr["error.generic"]);
  });

  it("keeps the server's own summary when the item code has no sentence", async () => {
    await i18n.changeLanguage("fr");
    const detail = "content: something only a newer server knows (+1 more)";
    const err = await problem({
      code: "validation_failed",
      detail,
      errors: [{ field: "content", code: "code_from_a_newer_server", message: "…" }],
    });
    expect(errorMessage(err)).toBe(detail);
  });

  it("says the rule of a SKILL.md refusal in French, never the checker's English", async () => {
    await i18n.changeLanguage("fr");
    const err = await problem({
      code: "validation_failed",
      detail: "content: Map keys must be unique",
      errors: [
        { field: "content", code: "skill_invalid_frontmatter", message: "Map keys must be unique" },
      ],
    });
    // No position in the checker's sentence, none in ours.
    expect(errorMessage(err)).toBe(
      agentsFr["editor.errorSkillInvalidFrontmatter"].replace("{{position}}", ""),
    );
    expect(errorMessage(err)).not.toContain("Map keys must be unique");
  });

  it("reads Better Auth's upper-case codes from the same table", async () => {
    await i18n.changeLanguage("fr");
    const err = new ApiError("INVALID_EMAIL_OR_PASSWORD", "Invalid email or password", 401);
    expect(errorMessage(err)).toBe(fr["apiError.invalid_email_or_password"]);
  });

  it("leaves a failure that names no known code as it is, without a prefix", async () => {
    await i18n.changeLanguage("fr");
    expect(errorMessage(new Error("Failed to fetch"))).toBe("Failed to fetch");
    expect(
      errorMessage(await problem({ code: "code_from_an_unknown_module", detail: "Nope" })),
    ).toBe("Nope");
  });
});
