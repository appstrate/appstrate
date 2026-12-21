// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from "node:async_hooks";
import { BASE_ERROR_CODES, betterAuth, getCurrentAdapter } from "better-auth";
import { APIError, createAuthMiddleware, getOAuthState, isAPIError } from "better-auth/api";
import type { GenericEndpointContext } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import type { MicrosoftEntraIDProfile, MicrosoftOptions } from "better-auth/social-providers";
import { magicLink } from "better-auth/plugins/magic-link";
import { createTransport, type Transporter } from "nodemailer";
import { and, eq, gt } from "drizzle-orm";
import {
  renderEmail,
  type EmailPropsMap,
  type EmailType,
  type RenderedEmail,
  type SupportedLocale,
} from "@appstrate/emails";
import type { BeforeSignupContext, AfterSignupContext } from "@appstrate/core/module";
import { db } from "./client.ts";
import * as schema from "./schema/index.ts";
import { profiles, orgInvitations, user } from "./schema/index.ts";
import { envSocialProviders, getEnv } from "@appstrate/env";
import {
  evaluateSignupPolicy,
  evaluateUnprivilegedSignup,
  isAllowedSignupDomain,
  isBootstrapOwner,
  isOperatorNamedEmail,
  normalizeEmail,
} from "./auth-policy.ts";
import { createBootstrapOrg } from "./bootstrap-org.ts";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./password-policy.ts";
import { credentialChangeHook, endOtherAccessAfterCredentialChange } from "./credential-change.ts";
import { hookSlot } from "./hook-slot.ts";
import { logger } from "./logger.ts";

export { CREDENTIAL_CHANGE_REVOCATION_FAILED } from "./credential-change.ts";

/**
 * True when a `pending` non-expired invitation exists for `email`. Used by
 * the platform signup gate to let invited users complete signup even when
 * `AUTH_DISABLE_SIGNUP=true`. The single SQL query keeps overhead
 * negligible — the `idx_org_invitations_email` index covers it.
 */
async function hasPendingInvitationByEmail(email: string): Promise<boolean> {
  const normalized = normalizeEmail(email);
  const [row] = await db
    .select({ id: orgInvitations.id })
    .from(orgInvitations)
    .where(
      and(
        eq(orgInvitations.email, normalized),
        eq(orgInvitations.status, "pending"),
        gt(orgInvitations.expiresAt, new Date()),
      ),
    )
    .limit(1);
  return !!row;
}

/**
 * Post-bootstrap side-effect hook. Fires once `createBootstrapOrg`
 * has actually inserted the org row — never on the idempotent no-op path.
 * apps/api wires this at boot to (a) emit `onOrgCreate` so the billing module's
 * free-tier gate and other module listeners observe the bootstrap org, and (b) provision
 * the default space + hello-world agent so the post-signup onboarding
 * path lands on a usable space, mirroring `POST /api/orgs`.
 *
 * Lives as an injection slot rather than a direct call because the
 * platform service layer (spaces, default-agent, module event bus)
 * lives in `apps/api`, which `packages/db` cannot import without inverting
 * the dependency graph.
 */
export interface PostBootstrapOrgInfo {
  orgId: string;
  slug: string;
  userId: string;
  userEmail: string;
}

type PostBootstrapOrgHook = (info: PostBootstrapOrgInfo) => Promise<void>;

const postBootstrapOrgHook = hookSlot<PostBootstrapOrgHook>();

export const setPostBootstrapOrgHook = postBootstrapOrgHook.set;

/**
 * Auto-create the bootstrap organization when the freshly-signed-up user
 * matches `AUTH_BOOTSTRAP_OWNER_EMAIL`. Delegates the idempotent create-or-noop
 * to `createBootstrapOrg`, which is shared with `apps/api/scripts/bootstrap-org.ts`.
 *
 * Runs in the BA `after` hook, after the profile row is inserted. Errors are
 * swallowed (logged): the user is already created and can be recovered via
 * the explicit `bootstrap-org.ts` script if the auto-path fails transiently.
 *
 * Realm-guarded: only fires for `platform` realm signups. Without this guard,
 * an OIDC end-user flow that happens to target `AUTH_BOOTSTRAP_OWNER_EMAIL`
 * (`realm = end_user:<spaceId>`) would provision a platform org for an
 * end-user, mixing audiences that the realm separation exists to keep apart.
 */
async function maybeBootstrapOrgForOwner(
  userId: string,
  email: string,
  realm: string,
): Promise<void> {
  if (realm !== "platform") return;
  if (!isBootstrapOwner(email)) return;
  const env = getEnv();
  try {
    const result = await createBootstrapOrg(userId, env.AUTH_BOOTSTRAP_ORG_NAME);
    if (!result.created) return;
    logger.info("auth: bootstrap org created for AUTH_BOOTSTRAP_OWNER_EMAIL", {
      userId,
      email,
      orgId: result.orgId,
      slug: result.slug,
    });
    const postBootstrap = postBootstrapOrgHook.get();
    if (postBootstrap) {
      // Side effects (event emit, default space, default agent) run in
      // apps/api. Failures here are logged but never break signup — the
      // org itself is already committed.
      try {
        await postBootstrap({
          orgId: result.orgId,
          slug: result.slug,
          userId,
          userEmail: email,
        });
      } catch (err) {
        logger.error("auth: post-bootstrap hook failed", {
          userId,
          email,
          orgId: result.orgId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    logger.error("auth: bootstrap org creation failed", {
      userId,
      email,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Env is read lazily inside `buildAuth()` rather than at module load time so
// that `_rebuildAuthForTesting()` can flip SMTP / social flags between tests
// without having to reload the module. All env-dependent derivations
// (`smtpEnabled`, `smtpTransport`, `socialProviders`, `basePlugins`) live
// inside `buildAuth()` for the same reason.

// ─── Signup hooks (injected at boot via module system) ───
//
// The platform exposes single injection slots consumed by the module
// loader (`apps/api/src/lib/boot.ts`) which fans out to every registered
// module's `beforeSignup` / `afterSignup` hook. Both signatures carry a
// `ctx` with the request headers so modules that need to read request
// state (e.g. the OIDC module's transaction binding, through
// `resolvePendingClientBinding`) can do so without adding a parallel hook
// channel.

type BeforeSignupHook = (email: string, ctx: BeforeSignupContext) => void | Promise<void>;

type AfterSignupHook = (
  user: { id: string; email: string },
  ctx: AfterSignupContext,
) => void | Promise<void>;

const beforeSignupHook = hookSlot<BeforeSignupHook>();
const afterSignupHook = hookSlot<AfterSignupHook>();

export const setBeforeSignupHook = beforeSignupHook.set;
export const setAfterSignupHook = afterSignupHook.set;

// ─── Realm resolver (injected at boot, typically by the OIDC module) ───
//
// Decides the `user.realm` value assigned to a brand-new Better Auth user
// row at creation time. The default ("platform") covers every signup flow
// driven by the platform itself (dashboard signup, org invitation, direct
// BA sign-up). The OIDC module overrides this via `setRealmResolver()`
// during its `init()` to return `"end_user:<spaceId>"` whenever the
// in-flight signup is bound to a space-level OAuth client — the
// single-user-pool isolation fix that prevents end-user sessions from
// being replayed against platform routes.
//
// Async signature so the resolver can look up the OAuth client's policy
// (which includes `spaceId`) in the short-TTL cache — same plumbing
// as `oidcBeforeSignupGuard`.
//
// The resolver receives the full request-scoped view Better Auth exposes to
// database hooks (CRIT-15): `headers` alone is NOT enough to bind the realm
// to the OAuth transaction on the BA-driven create legs. The social
// callback (`/callback/:id`) identifies its transaction by the OAuth
// `state` (readable server-side via BA's request-scoped OAuth state), and
// the magic-link verify leg (`/magic-link/verify`) identifies its
// transaction by the single-use `token` in `query`. `path` + `query` let
// the resolver key into server-side bindings the browser cannot strip or
// forge, instead of trusting an ambient cookie.

export interface RealmResolutionContext {
  /** Request headers — `null` when BA creates the user outside HTTP (seeds, scripts). */
  headers: Headers | null;
  /**
   * Better Auth endpoint route pattern driving the user creation (e.g.
   * `"/sign-up/email"`, `"/callback/:id"`, `"/magic-link/verify"`), when
   * known.
   */
  path: string | null;
  /** Concrete query params of that endpoint invocation, when known. */
  query: Record<string, unknown> | null;
}

/** What `setRealmResolver` installs; the OIDC module passes a function literal. */
type RealmResolver = (ctx: RealmResolutionContext) => Promise<string>;

const realmResolver = hookSlot<RealmResolver>();

export const setRealmResolver = realmResolver.set;

/**
 * `user.realm` of `userId`, or `undefined` when no such row exists. Inside a Better Auth
 * hook it reads through the adapter BA is writing with, so it sees the hook's own transaction.
 */
async function readUserRealm(
  userId: string,
  context: GenericEndpointContext | null,
): Promise<string | undefined> {
  if (context) {
    const adapter = await getCurrentAdapter(context.context.adapter);
    const found = await adapter.findOne<{ realm: string }>({
      model: "user",
      where: [{ field: "id", value: userId }],
      select: ["realm"],
    });
    return found?.realm;
  }
  const [row] = await db
    .select({ realm: user.realm })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.realm;
}

// A magic link and a social callback sign in, and link an identity to, an account of their
// transaction's realm only: asserted at Better Auth's writes. An idToken sign-in or link
// (`/sign-in/social`, `/link-social` with `idToken`) writes on its first leg, with no transaction:
// its audience resolves to the platform, so the instance's OAuth App never opens an account of a
// space. `readRealm` runs only on these legs with a resolver installed, so `account.delete` queries
// nothing elsewhere.
const AUDIENCE_BOUND_PATHS: ReadonlySet<string> = new Set([
  "/magic-link/verify",
  "/callback/:id",
  "/sign-in/social",
  "/link-social",
]);
/** The legs a browser follows: a refusal there redirects to the flow's error page. */
const REDIRECTED_AUDIENCE_PATHS: ReadonlySet<string> = new Set([
  "/magic-link/verify",
  "/callback/:id",
]);

async function assertSignInAudience(
  readRealm: () => Promise<string | undefined>,
  context: GenericEndpointContext | null,
): Promise<void> {
  const resolver = realmResolver.get();
  if (!context?.path || !AUDIENCE_BOUND_PATHS.has(context.path) || !resolver) return;
  const realm = await readRealm();
  if (realm === undefined) return;
  const query = (context.query ?? {}) as Record<string, unknown>;
  // A social callback whose transaction resolves to no audience (its client disabled since, an
  // authorize destination naming none) is refused like one of another audience: the resolver
  // throws there, which on this browser redirect would answer a bare error body.
  const expected = await resolver({
    headers: context.headers ?? null,
    path: context.path,
    query,
  }).catch((error: unknown) => {
    if (context.path !== "/callback/:id") throw error;
    return undefined;
  });
  if (realm === expected) return;
  logger.warn("auth: refused a sign-in for an account outside its audience", {
    expected,
    path: context.path,
  });
  // An idToken sign-in answers JSON: the same code as a closed sign-up, which says nothing of the
  // account's existence.
  if (!REDIRECTED_AUDIENCE_PATHS.has(context.path)) {
    throw new APIError("FORBIDDEN", { code: "signup_disabled", message: "signup_disabled" });
  }
  // A magic link carries its error page in the query; a social callback, in the OAuth state its
  // sign-in stored.
  const raw = query.errorCallbackURL ?? query.callbackURL;
  const callback =
    typeof raw === "string"
      ? decodeURIComponent(raw)
      : ((await getOAuthState().catch(() => null))?.errorURL ?? "/");
  throw refusalRedirect(context, callback, "signup_disabled");
}

// ─── Magic-link issued hook (injected at boot by the OIDC module) ───
//
// Fired from the magic-link plugin's `sendMagicLink` callback BEFORE the
// email leaves the transport, with the freshly minted single-use token, the
// verify URL Better Auth built for it and the request headers of the
// `sign-in/magic-link` call. The OIDC module uses it to persist a server-side
// `(token → OAuth client)` binding so the later `/magic-link/verify` leg —
// driven entirely by Better Auth — can resolve the user's realm from state
// the browser cannot strip or forge (CRIT-15), and to return the URL of its
// own confirmation page, which is the one the email then carries.
//
// FAIL CLOSED contract: if the hook throws, the email is NOT sent
// (`sendMagicLink` logs the failure and returns before sending). An
// OIDC-initiated magic link must never go out without its binding.

export interface MagicLinkIssuedInfo {
  /** The single-use magic-link token embedded in the emailed URL. */
  token: string;
  /** Normalized (lowercased/trimmed) recipient email. */
  email: string;
  /** Better Auth's verify URL for this token. */
  url: string;
  /** Headers of the `sign-in/magic-link` request — `null` outside HTTP. */
  headers: Headers | null;
}

/** Returns the URL to put in the email. */
type MagicLinkIssuedHook = (info: MagicLinkIssuedInfo) => Promise<string>;

const magicLinkIssuedHook = hookSlot<MagicLinkIssuedHook>();

export const setMagicLinkIssuedHook = magicLinkIssuedHook.set;
export const setCredentialChangeHook = credentialChangeHook.set;

/** Test-only: every injection slot, each with its `swapForTesting` (null = no module). */
export const _authHookSlotsForTesting = {
  postBootstrapOrg: postBootstrapOrgHook,
  beforeSignup: beforeSignupHook,
  afterSignup: afterSignupHook,
  realmResolver,
  magicLinkIssued: magicLinkIssuedHook,
  credentialChange: credentialChangeHook,
};

// ─── SMTP override (per-request) ─────────────────────────────────────────────
//
// Flows driven by a `level=space` OIDC client must send verification
// emails, magic-links, and password-reset mails through the TENANT's SMTP
// transport, not the instance env transport. The Better Auth singleton is
// built once at boot with callbacks that capture `smtpTransport` by closure
// — we cannot rebuild BA per request without defeating its plugin/cache
// assumptions. Instead, the OIDC module wraps each BA call in
// `withSmtpOverride(override, fn)`; the callbacks below look up
// `getSmtpOverride()` on every invocation and use the override's transport
// + `from` when present, falling back to the captured env transport for all
// other code paths (admin dashboard, org invitations, instance clients).

export interface SmtpOverride {
  transport: Transporter;
  fromAddress: string;
  fromName: string | null;
  tenantRealm?: string;
}

const smtpOverrideStore = new AsyncLocalStorage<SmtpOverride>();

// ─── Bootstrap-token redemption (per-request bypass) ─────────────────────────
//
// `AUTH_BOOTSTRAP_TOKEN` ships an instance with
// `AUTH_DISABLE_SIGNUP=true` so a fresh `curl|bash -s -- --yes` install
// is closed by default. The redemption route (`POST
// /api/auth/bootstrap/redeem`) needs to bypass that gate exactly once,
// for exactly the request that submitted a valid token. AsyncLocalStorage
// scoped to the redeem route's call to `auth.api.signUpEmail()` is the
// minimum-blast-radius primitive — same shape as `withSmtpOverride`.

const bootstrapTokenRedemptionStore = new AsyncLocalStorage<{ refusal?: string }>();

/** Run `fn` under the bootstrap-token bypass; `refusal` is the code of a 403 the create hook threw, which Better Auth answers as a success under mail verification. */
export async function withBootstrapTokenRedemption<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; refusal: string | undefined }> {
  const redemption: { refusal?: string } = {};
  const result = await bootstrapTokenRedemptionStore.run(redemption, fn);
  return { result, refusal: redemption.refusal };
}

function recordingRedemptionRefusal<A extends unknown[], R>(
  hook: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await hook(...args);
    } catch (err) {
      const redemption = bootstrapTokenRedemptionStore.getStore();
      if (redemption && isAPIError(err) && err.statusCode === 403) {
        redemption.refusal = err.body?.code ?? "bootstrap_signup_rejected";
      }
      throw err;
    }
  };
}

/** Run `fn` with `override` as the active SMTP context for any BA mail callback fired downstream. */
export function withSmtpOverride<T>(
  override: SmtpOverride | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!override) return fn();
  return smtpOverrideStore.run(override, fn);
}

/** Return the active SMTP override, if any. Called from BA mail callbacks. */
function getSmtpOverride(): SmtpOverride | undefined {
  return smtpOverrideStore.getStore();
}

function formatFrom(override: SmtpOverride): string {
  return override.fromName
    ? `"${override.fromName}" <${override.fromAddress}>`
    : override.fromAddress;
}

// ─── Social provider override (per-request) ──────────────────────────────────
//
// Flows driven by a `level=space` OIDC client must redirect through the
// TENANT's Google/GitHub OAuth App, not the platform's — so the consent
// screen shows the tenant's branding and audit/revocation happen on the
// tenant's OAuth App. The override carries the client id and secret; the
// space's stored `scopes` reach the outbound request as its `scopes`, which
// Better Auth adds to the provider's defaults. Like SMTP, we can't
// rebuild the BA singleton per request; instead the `socialProviders` entries
// below expose `clientId` / `clientSecret` as **getters** that look up an
// AsyncLocalStorage override before falling back to env. The OIDC module's
// BA `before` hook calls `enterSocialOverride()` after deciding which OIDC
// client the transaction serves and resolving per-space creds — all subsequent BA property
// accesses (in Google/GitHub provider factories, validate-authorization-code,
// create-authorization-url) see the tenant's creds.
//
// BA calls its social provider factories once at init with the `options`
// object (see `@better-auth/core/social-providers/google.mjs`). Each method
// on the returned provider reads `options.clientId` / `options.clientSecret`
// lazily via property access — confirmed in the 1.7.28 source. That's why the
// getters fire at request time rather than boot time.

export interface SocialOverride {
  google?: { clientId: string; clientSecret: string };
  github?: { clientId: string; clientSecret: string };
}

const socialOverrideStore = new AsyncLocalStorage<SocialOverride>();

/**
 * Run one Better Auth request inside its own, empty social-override scope.
 * The HTTP mount wraps every `/api/auth/*` request in it.
 *
 * The scope is a mutable object, not a value entered later: the OIDC
 * module's `before` hook resolves the tenant's creds after `await`s, and an
 * `AsyncLocalStorage.enterWith` made there does not reach the continuation
 * Better Auth runs the endpoint in. Mutating the object this `run` installed
 * does, and the object dies with the request, so two requests never share it
 * (`apps/api/src/modules/oidc/test/unit/social-override-isolation.test.ts`).
 */
export function runWithSocialOverrideScope<T>(fn: () => Promise<T>): Promise<T> {
  return socialOverrideStore.run({}, fn);
}

/**
 * Set the tenant's creds for the current Better Auth request. Throws outside
 * `runWithSocialOverrideScope`: a social sign-in reached without the scope
 * would otherwise run on the instance's creds without anyone noticing.
 * Called only from the OIDC module's social `before` hook
 * (`apps/api/src/modules/oidc/services/ba-social-override-plugin.ts`).
 */
export function enterSocialOverride(override: SocialOverride): void {
  const scope = socialOverrideStore.getStore();
  if (!scope) throw new Error("enterSocialOverride called outside a social override scope");
  Object.assign(scope, override);
}

/** Return the active social override, if any. Called from the getters below. */
export function getSocialOverride(): SocialOverride | undefined {
  return socialOverrideStore.getStore();
}

/**
 * Better Auth plugin list type. Exported so modules can strongly type their
 * `betterAuthPlugins()` return value without going through the `unknown[]`
 * erasure at the `@appstrate/core` contract layer.
 */
export type BetterAuthPluginList = NonNullable<Parameters<typeof betterAuth>[0]["plugins"]>;

/**
 * How module plugin contributions reach {@link createAuth}: as a THUNK, never
 * as an already-built array.
 *
 * A Better Auth plugin object is single-use. Building an auth instance runs
 * every plugin's `init(ctx)`, and an init may MUTATE a sibling plugin's
 * options — `@better-auth/cimd` calls `extendOAuthProvider()`, which appends
 * to `oauth-provider`'s `options.extensions`. Feeding the same objects to a
 * second `betterAuth()` call appends a second time, and the provider's
 * disjointness check then rejects the duplicate client-discovery id.
 *
 * A thunk makes each build produce fresh instances, so every build starts from
 * a clean plugin state. It also means a rebuild re-reads the env at plugin
 * construction time, which is the whole point of {@link _rebuildAuthForTesting}.
 */
export type BetterAuthPluginFactory = () => BetterAuthPluginList;

/**
 * Atomic check-and-increment backing Better Auth's built-in rate limiter.
 * The implementation lives in `apps/api` (it needs the platform's limiter
 * factory, which this package must not depend on) and reaches the auth
 * builder through {@link CreateAuthOptions}.
 */
export type BetterAuthRateLimitStorage = NonNullable<
  NonNullable<Parameters<typeof betterAuth>[0]["rateLimit"]>["customStorage"]
>;

/** Everything the platform supplies to {@link createAuth}. */
export interface CreateAuthOptions {
  /**
   * Module-contributed plugins, as a THUNK — plugin objects are single-use
   * (see {@link BetterAuthPluginFactory}), and the thunk is what lets
   * {@link _rebuildAuthForTesting} mint a fresh set.
   */
  plugins: BetterAuthPluginFactory;
  /** Shared storage for the built-in rate limiter. */
  rateLimitStorage: BetterAuthRateLimitStorage;
  /**
   * Whether the built-in limiter is armed. Better Auth arms it in production
   * only; the platform keeps that split so development and e2e are not held
   * to rules such as three sign-ups per ten seconds per IP, and the test
   * harness arms it to exercise the rules.
   */
  rateLimitEnabled: boolean;
  /** Header the platform stamps with the resolved client IP. */
  clientIpHeader: string;
}

// How long each emailed link stays valid: enforced by Better Auth, stated in the email.
export const MAGIC_LINK_TTL_SECONDS = 15 * 60;
const EMAIL_VERIFICATION_TTL_SECONDS = 60 * 60;
const RESET_PASSWORD_TTL_SECONDS = 60 * 60;

export const BA_MAGIC_LINK_VERIFY_PATH = "/api/auth/magic-link/verify";

/**
 * Better Auth's verify URL, re-pointed at a confirmation page that keeps its
 * query. The verify endpoint spends the token on its first GET and mail
 * scanners open the links they see, so the email carries a page that is inert
 * until its reader presses the button leading to the verify endpoint.
 *
 * `null` when `verifyUrl` is not the verify endpoint (a Better Auth upgrade
 * moved it): the caller emails the direct link, and the warning says so.
 */
export function magicLinkConfirmPageUrl(verifyUrl: string, pagePath: string): URL | null {
  const url = new URL(verifyUrl);
  if (url.pathname !== BA_MAGIC_LINK_VERIFY_PATH) {
    logger.warn("auth: unexpected magic-link verify path, emailing the direct link", {
      pathname: url.pathname,
    });
    return null;
  }
  url.pathname = pagePath;
  return url;
}

/** A named address (owner, platform admin) that no account holds yet. */
async function isUnclaimedReservedEmail(email: string): Promise<boolean> {
  if (!isOperatorNamedEmail(email)) return false;
  const [holder] = await db
    .select({ id: user.id })
    .from(user)
    .where(eq(user.email, normalizeEmail(email)))
    .limit(1);
  return !holder;
}

function warnReservedEmailRefused(): void {
  logger.warn(
    "auth: refused to move an account onto an address named in " +
      "AUTH_BOOTSTRAP_OWNER_EMAIL / AUTH_PLATFORM_ADMIN_EMAILS",
  );
}

function refusalRedirect(context: GenericEndpointContext, callback: string, code: string) {
  const target = new URL(callback, context.context.baseURL);
  target.searchParams.set("error", code);
  return context.redirect(target.toString());
}

/** An account of the tenant's realm, or an address with no account the environment does not name. */
async function isTenantRecipient(email: string, tenantRealm: string): Promise<boolean> {
  const [holder] = await db
    .select({ realm: user.realm })
    .from(user)
    .where(eq(user.email, normalizeEmail(email)))
    .limit(1);
  return holder ? holder.realm === tenantRealm : !isOperatorNamedEmail(email);
}

/** Send an auth email through the tenant transport when one is active, else the instance one. */
async function sendAuthMail(
  env: ReturnType<typeof getEnv>,
  smtpTransport: Transporter,
  to: string,
  { subject, html }: RenderedEmail,
): Promise<void> {
  const override = getSmtpOverride();
  if (override?.tenantRealm && !(await isTenantRecipient(to, override.tenantRealm))) {
    logger.warn(
      "auth: withheld an auth e-mail from a tenant transport, recipient not of its realm",
      {
        tenantRealm: override.tenantRealm,
      },
    );
    return;
  }
  const transport = override?.transport ?? smtpTransport;
  const from = override ? formatFrom(override) : env.SMTP_FROM;
  await transport.sendMail({ from, to, subject, html });
}

/** The language of the account, found by id, else by address; French when there is none. */
export async function accountLocale(
  userId: string | undefined,
  email: string,
): Promise<SupportedLocale> {
  const [row] = await db
    .select({ language: profiles.language })
    .from(profiles)
    .innerJoin(user, eq(user.id, profiles.id))
    .where(userId ? eq(user.id, userId) : eq(user.email, normalizeEmail(email)))
    .limit(1);
  return row?.language === "en" ? "en" : "fr";
}

// An error can quote an address in any case ("Recipient address rejected: <addr>"): every
// token holding an `@` is masked. Split, not a `x+@y+` regex, which backtracks quadratically.
function redactAddresses(message: string): string {
  return message
    .split(/([\s<>"']+)/)
    .map((token) => (token.includes("@") ? "<address>" : token))
    .join("");
}

function warnAuthMailNotSent(template: EmailType, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  logger.warn("auth: auth e-mail not sent", { template, error: redactAddresses(message) });
}

/** Sends `template` in the account's language. Never throws: no auth flow waits on a mail. */
async function sendAuthMailQuietly<T extends EmailType>(
  env: ReturnType<typeof getEnv>,
  smtpTransport: Transporter,
  to: string,
  template: T,
  props: Omit<EmailPropsMap[T], "locale">,
  userId?: string,
): Promise<void> {
  try {
    // A failed lookup costs the language, not the mail.
    const locale = await accountLocale(userId, to).catch(() => "fr" as const);
    const rendered = renderEmail(template, { ...props, locale } as EmailPropsMap[T]);
    await sendAuthMail(env, smtpTransport, to, rendered);
  } catch (err) {
    warnAuthMailNotSent(template, err);
  }
}

function buildBasePlugins(env: ReturnType<typeof getEnv>, smtpTransport: Transporter | null) {
  return [
    ...(smtpTransport
      ? [
          magicLink({
            // Signup via magic-link is allowed. The `databaseHooks.user.create.before`
            // chain still enforces per-context policy: the OIDC module's
            // `oidcBeforeSignupGuard` blocks creation for an OIDC client with
            // `allowSignup: false` (the client the link's token is bound to),
            // and the billing module's free-tier hook applies its own gate. Outside an OIDC
            // flow, magic-link signup is as open as email/password signup.
            disableSignUp: false,
            // Short-lived login link. A magic-link is a bearer credential: a
            // 7-day window let an attacker who later gained read access to the
            // recipient's inbox (forwarded mail, shared/compromised mailbox,
            // mail-archive breach) replay the link and take over the account.
            // 15 minutes is enough for a human to click through immediately
            // while closing the replay window.
            expiresIn: MAGIC_LINK_TTL_SECONDS,
            sendMagicLink: async ({ email, url: rawUrl, token }, mlCtx) => {
              const normalizedEmail = normalizeEmail(email);
              let url: string;
              try {
                // `EndpointContext.headers` is typed `HeadersInit` — copy
                // into a real `Headers` so the hook contract stays uniform
                // with the other signup-hook channels.
                const rawHeaders = mlCtx?.headers ?? mlCtx?.request?.headers ?? null;
                const issued = magicLinkIssuedHook.get();
                url = issued
                  ? await issued({
                      token,
                      email: normalizedEmail,
                      url: rawUrl,
                      headers: rawHeaders ? new Headers(rawHeaders) : null,
                    })
                  : (magicLinkConfirmPageUrl(rawUrl, "/magic-link/confirm")?.toString() ?? rawUrl);
              } catch (err) {
                // Fail closed: no link goes out without what the hook records.
                warnAuthMailNotSent("magic-link", err);
                return;
              }

              // Magic-link is now a pure passwordless-login channel. The
              // invitation flow does not ride on magic-link: an invited
              // user opens the `/invite/{token}` page and authenticates
              // through the standard login/signup path, then accepts. So a
              // single generic template covers every magic-link send.
              await sendAuthMailQuietly(env, smtpTransport, email, "magic-link", {
                email: normalizedEmail,
                url,
                expiresInMinutes: MAGIC_LINK_TTL_SECONDS / 60,
              });
            },
          }),
        ]
      : []),
  ];
}

/** Microsoft's fixed tenant of personal accounts (Better Auth does not export it). */
const MICROSOFT_CONSUMER_TENANT_ID = "9188040d-6c67-4c5b-b112-36a304b66dad";

/** Whether `MICROSOFT_TENANT_ID` admits an account of tenant `tid`. */
function microsoftTenantAdmits(tenant: string, tid: string): boolean {
  if (tenant === "common") return true;
  if (tenant === "organizations") return tid !== MICROSOFT_CONSUMER_TENANT_ID;
  if (tenant === "consumers") return tid === MICROSOFT_CONSUMER_TENANT_ID;
  return tid === tenant.toLowerCase();
}

/**
 * The tenant first. In the redirect flow Better Auth decodes the id_token and
 * checks neither its issuer nor its tenant: its `verifyClaims` serves only
 * the id_token sign-in door, closed here. So this rule does: the issuer must
 * name the token's own tenant, and `MICROSOFT_TENANT_ID` must admit that
 * tenant. The signature is not checked, because the token comes straight
 * from Microsoft's token endpoint over TLS (OIDC Core §3.1.3.7, step 6).
 *
 * Then the address. An Entra tenant admin can put ANY address in a user's
 * `email` claim, a domain the tenant does not own included ("nOAuth").
 * Microsoft's answer is `xms_edov` (email domain owner verified), an optional
 * ID-token claim the app registration must request. It vouches for a member
 * of the tenant only, so a guest (`idp` names another issuer) is refused
 * whatever `xms_edov` says. A personal account gets it too, as the string "1"
 * where a work account gets `true` (Better Auth types it boolean).
 *
 * A refused identity carries no email and stays unverified: Better Auth stops
 * a sign-in at `email_not_found` before creating or linking any user, and
 * refuses a link from the preferences because Microsoft is not one of
 * `accountLinking.trustedProviders`. Adding it there would let a refused
 * identity be linked.
 */
function microsoftProfileRule(tenant: string) {
  return (
    profile: MicrosoftEntraIDProfile,
  ): { emailVerified: true } | { email: undefined; emailVerified: false } => {
    const { tid } = profile;
    const tenantAdmitted =
      typeof tid === "string" &&
      profile.iss === `https://login.microsoftonline.com/${tid}/v2.0` &&
      microsoftTenantAdmits(tenant, tid);
    // `idp` is absent for a member, or names the tenant itself, in its v1 or
    // v2 issuer form.
    const member =
      !profile.idp ||
      profile.idp === `https://sts.windows.net/${tid}/` ||
      profile.idp === `https://login.microsoftonline.com/${tid}/v2.0`;
    const xmsEdov: unknown = profile.xms_edov;
    const verified = xmsEdov === true || xmsEdov === "1";
    if (tenantAdmitted && member && verified) return { emailVerified: true };
    logger.warn("auth: Microsoft sign-in refused", {
      tenantId: tid,
      reason: !tenantAdmitted
        ? "tenant_not_admitted"
        : !member
          ? "guest_account"
          : "email_domain_not_verified",
    });
    return { email: undefined, emailVerified: false };
  };
}

// ─── Auth — lazy factory ──────────────────────────────────
//
// The Better Auth instance is constructed lazily by `createAuth()` during
// boot, AFTER modules have registered their plugin contributions via
// `AppstrateModule.betterAuthPlugins()`. Module tables live in the core
// schema (resolved from the barrel), so no per-module schema merge is
// needed. All consumers must call `getAuth()` at request time / post-boot
// — never at module-evaluation time.
//
// Test harness: `test/setup/preload.ts` calls `createAuth()` during
// preload so module test runs boot cleanly.

function buildAuth(options: CreateAuthOptions) {
  const extraPlugins = options.plugins();
  const env = getEnv();
  const smtpEnabled = !!(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.SMTP_FROM);
  // Tests set `SMTP_HOST=__test_json__` to exercise the SMTP-enabled BA flow
  // (requireEmailVerification, sendOnSignUp, sendOnSignIn, …) without
  // needing an actual SMTP server. Nodemailer's `jsonTransport` accepts
  // every message and returns the serialized payload immediately, which
  // keeps BA's `runInBackgroundOrAwait` from hanging in tests.
  const smtpTransport = smtpEnabled
    ? env.SMTP_HOST === "__test_json__"
      ? createTransport({ jsonTransport: true })
      : createTransport({
          host: env.SMTP_HOST,
          port: env.SMTP_PORT,
          secure: env.SMTP_PORT === 465,
          auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
        })
    : null;
  const envSocial = envSocialProviders(env);
  // Google and GitHub are ALWAYS registered on BA so per-space credentials
  // injected via `enterSocialOverride()` (OIDC module plugin, see
  // `apps/api/src/modules/oidc/services/ba-social-override-plugin.ts`) have a
  // live provider factory to flow through — even when the env vars are
  // absent. At the call site the getter returns the override's value if
  // present, else the env value, else the empty string (which makes the
  // provider's own guard throw `CLIENT_ID_AND_SECRET_REQUIRED`). For a
  // transaction serving a `level=space` OIDC client the OIDC plugin either
  // sets the override or refuses the request before BA reads these.
  //
  // `anySocialEnabled` still gates account-linking on
  // env-configured providers only: per-space social applies exclusively to
  // `level=space` OIDC clients, which have their own auth surface —
  // the instance-wide account linking flag is an env concern.
  const anySocialEnabled = Object.values(envSocial).some(Boolean);
  const socialProviders: {
    google: { clientId: string; clientSecret: string };
    github: { clientId: string; clientSecret: string };
    microsoft?: MicrosoftOptions;
  } = {
    google: {
      get clientId() {
        return getSocialOverride()?.google?.clientId ?? env.GOOGLE_CLIENT_ID ?? "";
      },
      get clientSecret() {
        return getSocialOverride()?.google?.clientSecret ?? env.GOOGLE_CLIENT_SECRET ?? "";
      },
    },
    github: {
      get clientId() {
        return getSocialOverride()?.github?.clientId ?? env.GITHUB_CLIENT_ID ?? "";
      },
      get clientSecret() {
        return getSocialOverride()?.github?.clientSecret ?? env.GITHUB_CLIENT_SECRET ?? "";
      },
    },
    // Instance-level only: no per-space override, so it is registered only
    // when configured.
    ...(envSocial.microsoft && {
      microsoft: {
        clientId: env.MICROSOFT_CLIENT_ID!,
        clientSecret: env.MICROSOFT_CLIENT_SECRET!,
        tenantId: env.MICROSOFT_TENANT_ID,
        // Sign-in only: the SPA asks for no Graph access (`User.Read`) and no
        // refresh token (`offline_access`); a request naming `scopes` still
        // adds them, Better Auth appends those. The photo would land in
        // `user.image` as a base64 data URL.
        disableDefaultScope: true,
        scope: ["openid", "profile", "email"],
        disableProfilePhoto: true,
        // Let the user pick the account: without it Microsoft silently reuses
        // whichever account the browser is already signed in with.
        prompt: "select_account",
        // The SPA uses the redirect flow only: no client-supplied id_token door.
        disableIdTokenSignIn: true,
        mapProfileToUser: microsoftProfileRule(env.MICROSOFT_TENANT_ID),
      },
    }),
  };
  const basePlugins = buildBasePlugins(env, smtpTransport);
  const notifyPasswordChanged = async (account: { id: string; email: string }): Promise<void> => {
    if (!smtpTransport) return;
    await sendAuthMailQuietly(
      env,
      smtpTransport,
      account.email,
      "password-changed",
      {},
      account.id,
    );
  };
  const auth = betterAuth({
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { ...schema },
    }),

    baseURL: env.APP_URL,
    basePath: "/api/auth",
    // `secrets` signs and encrypts; `secret` decrypts data written before it.
    secret: env.BETTER_AUTH_SECRET,
    secrets: env.BETTER_AUTH_SECRETS,

    // Route Better Auth's internal logs through our structured pino logger
    // instead of its default console writer (repo rule: no console.*). Only
    // warn/error reach this sink (BA's default level), so the volume matches
    // the prior console output — it's just redirected and JSON-structured.
    //
    // Suppress one construction-time false positive: the google/github social
    // providers below are registered with empty placeholder creds ON PURPOSE
    // so the per-space OIDC social override (`enterSocialOverride`) has a live
    // provider factory to flow tenant creds through at request time. BA's
    // `!clientId` guard runs once at construction and can't see that
    // request-time override, so "Social provider … is missing clientId or
    // clientSecret" is noise here, not an actionable warning.
    logger: {
      log: (level, message, ...args) => {
        if (
          level === "warn" &&
          /^Social provider \w+ is missing clientId or clientSecret$/.test(message)
        ) {
          return;
        }
        // BA emits levels our pino logger doesn't implement as methods
        // (e.g. "success") — indexing `logger[level]` with one of those
        // would call `undefined(...)` and throw. Map anything outside the
        // pino method set to "info" so the bridge is always safe.
        const method =
          level === "debug" || level === "info" || level === "warn" || level === "error"
            ? level
            : "info";
        logger[method](message, args.length > 0 ? { args } : undefined);
      },
    },

    plugins: [...basePlugins, ...extraPlugins],

    rateLimit: {
      // Better Auth counts in per-process memory, so a fleet of replicas
      // grants each caller one budget per replica. The shared platform
      // limiter makes it one budget per caller.
      enabled: options.rateLimitEnabled,
      customStorage: options.rateLimitStorage,
    },

    emailAndPassword: {
      enabled: true,
      // The one place these two numbers are ENFORCED; every other declaration
      // of them reports this one (`src/password-policy.ts` states the rule).
      // `maxPasswordLength` is set explicitly even though it equals Better
      // Auth's own default: left unset, the ceiling the routes' Zod bounds
      // report was a framework default they could not see, and `auth-bootstrap`
      // had already drifted to 256 above it — a 200-character password cleared
      // its Zod and was refused here, surfacing to the caller as that route's
      // generic `bootstrap_signup_rejected` 400, which names no length.
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
      requireEmailVerification: !!smtpTransport,
      // Every reset path lands here. Revoke before the mail, so a slow
      // transport cannot widen the window.
      onPasswordReset: async ({ user }): Promise<void> => {
        try {
          const { internalAdapter } = await auth.$context;
          await endOtherAccessAfterCredentialChange(internalAdapter, user, null);
        } finally {
          await notifyPasswordChanged(user);
        }
      },
      // Test-only fast password hasher. Better Auth's default is scrypt
      // (deliberately slow — ~35ms/hash), which dominates the test suite since
      // most tests sign up a real user per `beforeEach`. When the test harness
      // sets AUTH_FAST_TEST_HASH=1 (see test/setup/preload.ts), swap in a plain
      // SHA-256 hash: the round-trip (hash→verify) still works, so every auth
      // code path keeps full coverage — only the (irrelevant-to-tests) hash
      // strength changes. Hard-gated on NODE_ENV !== "production" so a leaked
      // flag can never weaken real password hashing in a production deployment.
      ...(process.env.AUTH_FAST_TEST_HASH === "1" &&
        process.env.NODE_ENV !== "production" && {
          password: {
            hash: async (password: string): Promise<string> =>
              new Bun.CryptoHasher("sha256").update(password).digest("hex"),
            verify: async ({
              hash,
              password,
            }: {
              hash: string;
              password: string;
            }): Promise<boolean> =>
              new Bun.CryptoHasher("sha256").update(password).digest("hex") === hash,
          },
        }),
      ...(smtpTransport && {
        resetPasswordTokenExpiresIn: RESET_PASSWORD_TTL_SECONDS,
        sendResetPassword: async ({ user, url }) => {
          await sendAuthMailQuietly(
            env,
            smtpTransport,
            user.email,
            "reset-password",
            { email: user.email, url, expiresInMinutes: RESET_PASSWORD_TTL_SECONDS / 60 },
            user.id,
          );
        },
        // The signup answer is the same as for a free address, so the SPA
        // announces an email: this is it, sent to the account's owner.
        onExistingUserSignUp: async ({ user }) => {
          await sendAuthMailQuietly(
            env,
            smtpTransport,
            user.email,
            "existing-account",
            {},
            user.id,
          );
        },
      }),
    },

    ...(smtpTransport && {
      emailVerification: {
        sendOnSignUp: true,
        sendOnSignIn: true,
        autoSignInAfterVerification: true,
        expiresIn: EMAIL_VERIFICATION_TTL_SECONDS,
        sendVerificationEmail: async ({ user, url }) => {
          // An address with no account is the target of an e-mail change.
          if (await isUnclaimedReservedEmail(user.email)) return warnReservedEmailRefused();
          await sendAuthMailQuietly(
            env,
            smtpTransport,
            user.email,
            "verification",
            { user, url, expiresInMinutes: EMAIL_VERIFICATION_TTL_SECONDS / 60 },
            user.id,
          );
        },
      },
    }),

    // Server-side rather than the client's `revokeOtherSessions`, so every caller gets it.
    hooks: {
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/change-password") return;
        if (isAPIError(ctx.context.returned)) return;
        const caller = ctx.context.session;
        if (!caller) throw new Error("/change-password succeeded without a session in context");
        // With `revokeOtherSessions`, Better Auth swapped the caller's session for a new one.
        const kept = ctx.context.newSession ?? caller;
        try {
          await endOtherAccessAfterCredentialChange(
            ctx.context.internalAdapter,
            caller.user,
            kept.session.id,
          );
        } finally {
          await notifyPasswordChanged(caller.user);
        }
      }),
    },

    socialProviders,

    account: {
      accountLinking: {
        enabled: anySocialEnabled,
        // No trusted provider: linking takes the provider's assertion that the e-mail is verified.
        allowDifferentEmails: true,
      },
    },

    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24, // Refresh every 24h
      // Better Auth freshness gate for sensitive endpoints (unlink-account,
      // delete-user): sessions older than this must re-authenticate first.
      // The SPA catches SESSION_NOT_FRESH and walks the user through a
      // re-login (see apps/web/src/pages/account/security.tsx), so
      // keeping the gate costs one extra re-login for sessions older than
      // 24h and keeps stolen-cookie damage bounded — a cookie older than a
      // day can't unlink providers without a fresh step-up sign-in.
      freshAge: 60 * 60 * 24, // 24h (BA default, made explicit)
      // OFF by default, opt-in per deployment via
      // `AUTH_SESSION_COOKIE_CACHE_SECONDS` (0 = off).
      //
      // Better Auth issue #7607 reports that an expired `session_data` is not
      // always regenerated from the still-valid `session_token`, logging the
      // user out on the next request. The behavior is measured against this
      // repo's Better Auth version and plugin set:
      // `test/integration/auth/session-cookie-cache.test.ts` drives
      // expiry-then-request, logout, cross-device revocation, the
      // freshness gate and the realm guard with the cache enabled.
      //
      // What enabling it buys: one fewer DB read per authenticated request.
      // What it costs: a revoked session keeps working until the cached copy
      // expires — a real revocation delay, bounded by the configured TTL. The
      // trade is a deployment decision, so it is a knob, not a constant.
      cookieCache:
        env.AUTH_SESSION_COOKIE_CACHE_SECONDS > 0
          ? { enabled: true, maxAge: env.AUTH_SESSION_COOKIE_CACHE_SECONDS }
          : { enabled: false },
      additionalFields: {
        // Denormalized from `user.realm` by `databaseHooks.session.create.before`.
        // Same reason as `user.additionalFields.realm`: BA's adapter strips
        // columns not declared here.
        realm: { type: "string", required: false, input: false },
      },
    },

    user: {
      additionalFields: {
        // `realm` is set by `databaseHooks.user.create.before` via the
        // injected realm resolver (see `setRealmResolver`). Declared here
        // so BA's drizzle adapter doesn't strip it out of the create
        // payload — BA filters the INSERT data against its own derived
        // schema, which only includes columns declared via
        // `additionalFields`. Without this, the `{ data: { realm } }`
        // returned from the before-hook never reaches the DB and every
        // new user falls back to the SQL default ("platform").
        realm: { type: "string", required: false, input: false },
      },
      changeEmail: {
        enabled: true,
        updateEmailWithoutVerification: !smtpTransport,
        // The owner is told at the current address, and must approve there,
        // before anything is sent to the new one.
        ...(smtpTransport && {
          sendChangeEmailConfirmation: async ({ user, newEmail, url }) => {
            // Answered like a taken address; `user.update.before` refuses a link issued earlier.
            if (await isUnclaimedReservedEmail(newEmail)) return warnReservedEmailRefused();
            await sendAuthMailQuietly(
              env,
              smtpTransport,
              user.email,
              "email-change-confirmation",
              { newEmail, url, expiresInMinutes: EMAIL_VERIFICATION_TTL_SECONDS / 60 },
              user.id,
            );
          },
        }),
      },
    },

    trustedOrigins: env.TRUSTED_ORIGINS,

    advanced: {
      ipAddress: {
        // The platform resolves the client IP under its own `TRUST_PROXY`
        // model (a hop COUNT, which `trustedProxies` — a list of proxy
        // addresses — cannot express) and states the answer on this header.
        // Naming it alone keeps Better Auth from parsing `x-forwarded-for`
        // on its own, so its rate limiter and its session records key on the
        // same address every other platform limiter does.
        // One writer: the edge middleware `apps/api/src/middleware/client-ip.ts`
        // overwrites the header on the inbound request, so the handler mount
        // and every `auth.api.*` call passed `c.req.raw.headers` read the
        // platform's answer and never a caller-supplied one.
        ipAddressHeaders: [options.clientIpHeader],
      },
      // Explicit per-cookie defaults — Better Auth applies these to the
      // session cookie + every plugin-issued cookie (CSRF, etc.). Pinning
      // them here removes "what does BA's default do?" from every
      // security audit.
      //
      //   sameSite: "lax"   — allows top-level GET nav with the session
      //                       (link clicks from email, social cards) but
      //                       blocks cross-origin form-POSTs that could
      //                       mount a CSRF amplifier on top of
      //                       `cors({ credentials: true })`.
      //   secure:   true    — forbids the cookie from leaving the TLS
      //                       boundary. Browsers tolerate `Secure` on
      //                       http://localhost in dev, so this is safe to
      //                       hard-code on rather than gating on
      //                       NODE_ENV.
      //   httpOnly: true    — already BA's default; reasserted for
      //                       consistency.
      //   partitioned: true — opt-in to CHIPS so an embedded portal
      //                       iframe gets its own cookie jar (Chromium /
      //                       Edge / Firefox 128+); browsers that don't
      //                       implement CHIPS just ignore the attribute.
      defaultCookieAttributes: {
        sameSite: "lax" as const,
        secure: true,
        httpOnly: true,
        partitioned: true,
      },
      ...(env.COOKIE_DOMAIN
        ? {
            crossSubDomainCookies: {
              enabled: true,
              domain: env.COOKIE_DOMAIN,
            },
          }
        : {}),
    },

    databaseHooks: {
      user: {
        create: {
          before: recordingRedemptionRefusal(async (user, context) => {
            const ctx = context as
              | {
                  headers?: Headers;
                  request?: { headers?: Headers };
                  path?: string;
                  query?: Record<string, unknown>;
                }
              | null
              | undefined;
            // BA stores request headers in two possible locations depending
            // on the code path: `context.headers` for email/password signup,
            // `context.request.headers` for social OAuth callbacks. Match
            // BA's own fallback chain (see internal-adapter.mjs) — missing
            // this second path was the bug that let social signups bypass
            // the OIDC `beforeSignup` guard. `context` is `null` when BA
            // creates users outside an HTTP request (seeds, admin scripts).
            const headers = ctx?.headers ?? ctx?.request?.headers ?? null;
            // Platform-level signup gate (self-hosting lockdown). Runs FIRST
            // so the cheapest, most specific decision wins before any module
            // hook. A pending invitation overrides BOTH closed mode and the
            // domain allowlist (see `invited` below).
            const envForGate = getEnv();
            // Bootstrap-token redemption — explicitly
            // bypasses the `AUTH_DISABLE_SIGNUP` gate. The redeem route
            // has already verified a single-use 256-bit token against
            // `env.AUTH_BOOTSTRAP_TOKEN` via timing-safe compare; trying
            // to also satisfy `evaluateSignupPolicy` would force the
            // operator to also ship `AUTH_PLATFORM_ADMIN_EMAILS`, which
            // defeats the point of "no email needed at install time".
            //
            // The bypass is SCOPED — it covers only the closed-mode
            // gate (`AUTH_DISABLE_SIGNUP`). An active domain allowlist
            // (`AUTH_ALLOWED_SIGNUP_DOMAINS`) remains load-bearing
            // because the operator explicitly chose to lock down which
            // emails can register — except for the address the operator
            // named as owner. A pending invitation also overrides
            // both gates (Infisical-style breakage avoidance), matching
            // the non-bypass evaluator's logic.
            const bootstrapTokenBypass = bootstrapTokenRedemptionStore.getStore() !== undefined;
            // A named account takes proof: the bootstrap token, or a row born verified.
            const bornVerified = (user as { emailVerified?: boolean }).emailVerified === true;
            if (isOperatorNamedEmail(user.email) && !bootstrapTokenBypass && !bornVerified) {
              logger.warn(
                "auth: refused to create an account named in AUTH_BOOTSTRAP_OWNER_EMAIL / " +
                  "AUTH_PLATFORM_ADMIN_EMAILS without proof of ownership — see " +
                  "examples/self-hosting/AUTH_MODES.md",
              );
              const unprivileged = evaluateUnprivilegedSignup(user.email);
              if (!unprivileged.allowed) {
                throw new APIError("FORBIDDEN", {
                  message: unprivileged.reason,
                  code: unprivileged.reason,
                });
              }
              // Under mail verification Better Auth answers a 403 as it does a taken address.
              throw smtpEnabled
                ? new APIError("FORBIDDEN", { message: "signup_disabled", code: "signup_disabled" })
                : APIError.from(
                    "UNPROCESSABLE_ENTITY",
                    BASE_ERROR_CODES.USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL,
                  );
            }
            // A pending invitation for this exact email overrides the signup
            // gate (Infisical-style breakage avoidance) so an invited user can
            // complete signup even when signup is locked down. It is matched on
            // EMAIL ALONE — the invitation token is not available at signup —
            // so it is NOT proof of inbox ownership (it only means an org admin
            // typed this address) and must NEVER verify the email. The lookup is index-covered
            // (`idx_org_invitations_email`); signups are infrequent, so the
            // unconditional query is negligible.
            const invited = await hasPendingInvitationByEmail(user.email);
            const gateActive =
              envForGate.AUTH_DISABLE_SIGNUP || envForGate.AUTH_ALLOWED_SIGNUP_DOMAINS.length > 0;
            if (gateActive) {
              if (bootstrapTokenBypass) {
                if (
                  envForGate.AUTH_ALLOWED_SIGNUP_DOMAINS.length > 0 &&
                  !invited &&
                  !isBootstrapOwner(user.email)
                ) {
                  if (!isAllowedSignupDomain(user.email)) {
                    logger.info("auth: bootstrap-token bypass blocked by domain allowlist", {
                      email: user.email,
                    });
                    throw new APIError("FORBIDDEN", {
                      message: "signup_domain_not_allowed",
                      code: "signup_domain_not_allowed",
                    });
                  }
                }
              } else {
                const decision = evaluateSignupPolicy(user.email, invited);
                if (!decision.allowed) {
                  logger.info("auth: platform signup gate blocked signup", {
                    email: user.email,
                    reason: decision.reason,
                  });
                  throw new APIError("FORBIDDEN", {
                    message: decision.reason,
                    code: decision.reason,
                  });
                }
              }
            }
            // Forward the transaction-scoped view (path + query, on top of
            // headers) so module hooks can bind their decisions to the OAuth
            // transaction rather than an ambient cookie — see
            // `RealmResolutionContext`. The extra fields ride alongside the
            // `BeforeSignupContext` contract; modules that only read
            // `headers` are unaffected.
            const signupHookCtx: BeforeSignupContext & {
              path: string | null;
              query: Record<string, unknown> | null;
            } = { headers, path: ctx?.path ?? null, query: ctx?.query ?? null };
            const beforeSignup = beforeSignupHook.get();
            if (beforeSignup) {
              await beforeSignup(user.email, signupHookCtx);
            }
            // No resolver (no OIDC module) means "platform". A bootstrap-token
            // redeem is "platform" whatever the request carries: an
            // instance-owner row in another realm is unrecoverable.
            const resolver = realmResolver.get();
            const realm = bootstrapTokenBypass
              ? "platform"
              : resolver
                ? await resolver({
                    headers,
                    path: ctx?.path ?? null,
                    query: ctx?.query ?? null,
                  })
                : "platform";
            return { data: { realm } };
          }),
          after: async (user, context) => {
            await db.insert(profiles).values({
              id: user.id,
              displayName: user.name || user.email,
              language: "fr",
            });
            // Read the realm written by the before-hook. BA's drizzle adapter
            // returns the inserted row, so `user.realm` is populated when the
            // additionalField is declared. Fall back to "platform" if the
            // adapter strips it (defensive — the SQL default matches anyway).
            const realm = (user as { realm?: string }).realm ?? "platform";
            // Self-hosting bootstrap path — auto-create the
            // root org for AUTH_BOOTSTRAP_OWNER_EMAIL. Idempotent. Runs
            // BEFORE the module after-hook so the billing module's free-tier hook etc.
            // see a coherent state.
            try {
              await maybeBootstrapOrgForOwner(user.id, user.email, realm);
            } catch (err) {
              logger.error("auth: bootstrap org creation failed", {
                userId: user.id,
                email: user.email,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            const afterSignup = afterSignupHook.get();
            if (afterSignup) {
              const ctx = context as
                | {
                    headers?: Headers;
                    request?: { headers?: Headers };
                    path?: string;
                    query?: Record<string, unknown>;
                  }
                | null
                | undefined;
              const headers = ctx?.headers ?? ctx?.request?.headers ?? null;
              // Same transaction-scoped extension as the before-hook — lets
              // the OIDC after-signup handler resolve the in-flight OAuth
              // client from the transaction binding instead of the cookie.
              const afterCtx: AfterSignupContext & {
                path: string | null;
                query: Record<string, unknown> | null;
              } = { headers, path: ctx?.path ?? null, query: ctx?.query ?? null };
              await afterSignup({ id: user.id, email: user.email }, afterCtx);
            }
          },
        },
        update: {
          // No account moves onto a named address; every writer of `user.email` passes here.
          before: async (data, context) => {
            const next = (data as { email?: unknown }).email;
            if (typeof next !== "string") return;
            if (!(await isUnclaimedReservedEmail(next))) return;
            warnReservedEmailRefused();
            const callbackURL: unknown = context?.query?.callbackURL;
            if (context?.path === "/verify-email" && typeof callbackURL === "string") {
              throw refusalRedirect(context, callbackURL, "email_change_refused");
            }
            throw new APIError("FORBIDDEN", {
              message: "email_change_refused",
              code: "email_change_refused",
            });
          },
        },
      },
      account: {
        // A social callback links its identity to the account holding the address: never one of
        // another realm.
        create: {
          before: async (account, context) => {
            await assertSignInAudience(() => readUserRealm(account.userId, context), context);
          },
        },
        delete: {
          before: async (account, context) => {
            await assertSignInAudience(() => readUserRealm(account.userId, context), context);
          },
        },
      },
      session: {
        create: {
          // Denormalize `user.realm` onto the session row so the request-time
          // realm guard in the auth pipeline (`requirePlatformRealm`) can
          // reject mismatched audiences without an extra user-table lookup
          // on every request. BA creates the session row by INSERT — we
          // return a patch to merge the realm before the write.
          before: async (sess, context) => {
            // One read serves both the audience check and the patch.
            const realm = await readUserRealm(sess.userId, context);
            if (realm === undefined) {
              throw new Error(
                `auth: no user row for session user ${sess.userId} — refusing to create a session without its realm`,
              );
            }
            await assertSignInAudience(async () => realm, context);
            return { data: { realm } };
          },
        },
      },
    },
  });
  return auth;
}

// ─── Factory + lazy singleton ────────────────────────────

type AuthInstance = ReturnType<typeof buildAuth>;

let _auth: AuthInstance | null = null;
let _options: CreateAuthOptions | null = null;

/**
 * Construct the Better Auth singleton. Idempotent — subsequent calls are
 * no-ops. Must be called once during boot, after modules have loaded, so
 * that any plugins contributed via `AppstrateModule.betterAuthPlugins()`
 * are merged with `basePlugins`. Module tables already live in the core
 * schema, so the Drizzle adapter resolves them from the barrel directly.
 */
export function createAuth(options: CreateAuthOptions): void {
  if (_auth) return;
  _options = options;
  _auth = buildAuth(options);
}

/**
 * Test-only: rebuild the Better Auth singleton with the CURRENT env. Lets
 * tests flip SMTP / social / cookie-domain flags at runtime and verify the
 * resulting behavior (email-verification flow, social provider config,
 * …). The plugin factory passed to `createAuth()` is re-invoked so modules
 * don't need to re-register — and so the rebuild gets plugin instances of
 * its own rather than re-initializing the ones the previous build already
 * mutated.
 *
 * DO NOT call this from production code — it defeats the whole point of
 * the idempotent singleton. It exists solely so the module test preload
 * can opt certain test files into an SMTP-enabled auth instance without
 * having to reload the entire process.
 */
export function _rebuildAuthForTesting(): void {
  if (!_options) {
    throw new Error("auth not initialized — createAuth() must run before a rebuild");
  }
  _auth = buildAuth(_options);
}

/** Get the Better Auth instance. Throws if `createAuth()` has not yet run. */
export function getAuth(): AuthInstance {
  if (!_auth) {
    throw new Error(
      "auth not initialized — createAuth() must run during boot before any auth access",
    );
  }
  return _auth;
}
