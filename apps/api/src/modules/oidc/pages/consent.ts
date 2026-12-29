// SPDX-License-Identifier: Apache-2.0

/**
 * End-user consent page.
 *
 * Served at GET /api/oauth/consent after a successful login. The
 * Better Auth oauth-provider plugin hands the flow off here with a pending
 * authorization-code state; the user sees the client's name + requested
 * scopes and clicks "Autoriser" or "Refuser". The form POST completes the
 * authorization code exchange back inside the plugin.
 *
 * A CSRF token pairs with a signed cookie to prevent cross-site consent
 * forgery — the POST handler rejects any submission where the token body
 * field does not match the cookie.
 */

import { isLoopbackHost } from "@better-auth/core/utils/host";
import { html, type RawHtml } from "./html.ts";
import { renderLayout } from "./layout.ts";
import type { ResolvedSpaceBranding } from "../services/branding.ts";
import type { OAuthClientLevel } from "../services/oauth-admin.ts";

/**
 * Consent-screen descriptions, French (the hosted OAuth pages are FR-only). One whose effect goes
 * beyond its verb says so: data sent outside, a budget spent, agents that run with nobody there.
 * Exported so the scope-label parity test can assert coverage against the
 * authoritative scope vocabulary.
 */
export const SCOPE_DESCRIPTIONS_FR: Record<string, string> = {
  openid: "Votre identité",
  profile: "Votre profil",
  email: "Votre adresse email",
  offline_access: "Rester connecté (jeton de rafraîchissement)",
  "agents:read": "Lister vos agents",
  "agents:write": "Créer et modifier des agents",
  "agents:configure": "Configurer les agents (modèle, taille d'exécution, valeurs d'entrée)",
  "agents:delete": "Supprimer des agents",
  "agents:run": "Lancer des agents pour vous, et consommer le budget qui les paie",
  "runs:read": "Consulter votre historique d'exécutions",
  "runs:read-all": "Consulter toutes les exécutions de vos espaces, pas seulement les vôtres",
  "runs:cancel": "Annuler vos exécutions en cours",
  "runs:delete": "Supprimer l'historique des exécutions",
  "files:read": "Consulter les fichiers produits par vos exécutions",
  "files:delete": "Supprimer des fichiers",
  "schedules:read": "Consulter les planifications d'agents de vos espaces",
  "schedules:write": "Planifier des agents, qui se lanceront ensuite sans vous",
  "schedules:delete": "Supprimer des planifications d'agents",
  "integrations:read": "Lister vos intégrations et connexions",
  "integrations:write": "Créer et modifier des intégrations",
  "integrations:delete": "Supprimer des intégrations",
  "integrations:install": "Installer des intégrations dans vos espaces",
  "integrations:uninstall": "Désinstaller des intégrations de vos espaces",
  "integrations:connect": "Ajouter des connexions en votre nom",
  "integrations:disconnect": "Retirer vos connexions",
  "credential-proxy:call-own": "Appeler des services externes avec vos comptes connectés",
  "credential-proxy:call":
    "Appeler des services externes avec vos comptes connectés et ceux partagés dans vos espaces",
  "skills:read": "Lister les skills disponibles",
  "skills:write": "Créer et modifier des skills",
  "skills:delete": "Supprimer des skills",
  "models:read": "Lister les modèles LLM disponibles",
  "models:write": "Ajouter et modifier des modèles LLM de l'organisation",
  "models:delete": "Supprimer des modèles LLM de l'organisation",
  "llm-proxy:call": "Appeler en votre nom les modèles LLM configurés, et consommer leur budget",
  "spaces:read": "Lister vos espaces",
  "spaces:delete": "Supprimer des espaces, avec leurs exécutions et leurs fichiers",
  "end-users:read": "Lister les utilisateurs finaux de vos espaces",
  "end-users:write": "Créer et modifier des utilisateurs finaux",
  "end-users:delete": "Supprimer des utilisateurs finaux",
  // Module-contributed scopes, requestable while their module is loaded.
  "webhooks:read": "Consulter les webhooks de vos espaces",
  "webhooks:write":
    "Créer et modifier des webhooks, qui envoient les résultats des exécutions à une adresse externe",
  "webhooks:delete": "Supprimer des webhooks",
  "mcp:read": "Consulter via MCP ce que vous pouvez voir, sans rien modifier",
  "mcp:invoke": "Agir via MCP en votre nom : créer, modifier, supprimer, lancer des agents",
};

/**
 * Human description for a scope, falling back to the raw scope string.
 *
 * The fallback keeps the page rendering, but a user asked to grant
 * `llm-proxy:call` verbatim cannot meaningfully consent — so the fallback is a
 * crash guard, never the plan. `test/unit/oauth-scope-labels.test.ts` fails when
 * a requestable scope reaches here without an entry above.
 */
function describeScope(scope: string): string {
  return SCOPE_DESCRIPTIONS_FR[scope] ?? scope;
}

interface ConsentPageProps {
  clientName: string;
  scopes: string[];
  /**
   * Level of the client the user is authorizing. Decides whether the scope
   * list is described as a limit — see {@link reachNotice}.
   */
  clientLevel: OAuthClientLevel;
  /** Whether every token this authorization can yield is bound to an MCP resource. */
  mcpBound: boolean;
  /**
   * Set for a client that registered itself (DCR, CIMD), whose name is its own
   * claim: the `client_id` and the `redirect_uri` of the request being approved.
   */
  selfRegistered: { clientId: string; redirectUri: string } | null;
  /** Form action — typically `/api/oauth/consent${queryString}`. */
  action: string;
  /** CSRF token injected into the form + paired cookie. */
  csrfToken: string;
  /** Resolved branding for the owning space. */
  branding: ResolvedSpaceBranding;
  /** Optional error message displayed above the form. */
  error?: string;
}

const FULL_REACH_NOTICE_FR =
  "Cette application se connecte en votre nom : dans l'organisation qu'elle cible, " +
  "elle agit avec vos propres droits. La liste ci-dessus décrit l'accès demandé, " +
  "elle ne le restreint pas.";

const MCP_INVOKE_NOTICE_FR =
  "Cette application pourra faire, dans l'organisation ou l'espace qu'elle cible, tout ce que " +
  "votre rôle vous permet d'y faire.";

const MCP_READ_NOTICE_FR =
  "Accès en lecture seule : cette application verra ce que votre rôle vous permet de voir, " +
  "sans pouvoir créer, modifier, supprimer ni lancer quoi que ce soit.";

/**
 * What the authorization grants beyond the words of the scope list.
 *
 * `org` and `space` tokens carry the scope claim as a ceiling, so the list is
 * the limit it looks like. An `instance` token bound to an MCP resource is held
 * to its MCP scopes (`mcpTokenCeiling`), and serves nothing without `mcp:read`.
 * Any other `instance` token is the user, whatever its claim names.
 */
function reachNotice(props: ConsentPageProps): string | undefined {
  if (props.clientLevel !== "instance") return undefined;
  if (!props.mcpBound) return FULL_REACH_NOTICE_FR;
  if (!props.scopes.includes("mcp:read")) return undefined;
  return props.scopes.includes("mcp:invoke") ? MCP_INVOKE_NOTICE_FR : MCP_READ_NOTICE_FR;
}

/**
 * Where the authorization code goes. `URL` serializes a host in ASCII, so an
 * internationalized name cannot pass for another. A private-use scheme (RFC 8252
 * §7.1) has no host to name: whichever application of the device claimed it opens.
 */
function codeDestination(redirectUri: string): { name: string; onDevice: boolean } {
  const url = new URL(redirectUri);
  if (url.protocol === "https:" || url.protocol === "http:") {
    return { name: url.hostname, onDevice: isLoopbackHost(url.hostname) };
  }
  return { name: url.host ? `${url.protocol}//${url.host}` : url.protocol, onDevice: true };
}

/** The host serving the client's metadata document (CIMD), when its id is that document's URL. */
function metadataDocumentHost(clientId: string): string | undefined {
  const url = URL.canParse(clientId) ? new URL(clientId) : undefined;
  return url?.protocol === "https:" ? url.hostname : undefined;
}

function identityBlock({ clientId, redirectUri }: { clientId: string; redirectUri: string }) {
  const publisher = metadataDocumentHost(clientId);
  const destination = codeDestination(redirectUri);
  return html`<dl class="identity">
      ${
        publisher
          ? html`<dt>Application publiée par</dt>
              <dd>${publisher}</dd>`
          : null
      }
      <dt>Accès transmis à</dt>
      <dd>${destination.name}</dd>
    </dl>
    ${
      destination.onDevice
        ? html`<p class="warning">
            Cet accès sera transmis à un programme de votre appareil, et un autre programme que
            celui que vous attendez peut le recevoir. N'autorisez que si vous venez vous-même de
            lancer cette connexion.
          </p>`
        : null
    }`;
}

export function renderConsentPage(props: ConsentPageProps): RawHtml {
  const scopeItems = props.scopes.map((s) => html`<li>${describeScope(s)}</li>`);
  const notice = reachNotice(props);
  const title = `Autorisation — ${props.branding.name}`;
  const errorBlock = props.error ? html`<div class="error" role="alert">${props.error}</div>` : "";
  const bodyHtml = html`
    <h1>Autorisation</h1>
    ${errorBlock}
    <p>
      <span class="client">${props.clientName}</span> souhaite accéder à votre compte
      ${props.branding.name}.
    </p>
    ${props.selfRegistered ? identityBlock(props.selfRegistered) : null}
    <p>Accès demandé :</p>
    <ul class="scopes">
      ${scopeItems}
    </ul>
    ${notice ? html`<p class="notice">${notice}</p>` : null}
    <div class="actions">
      <form method="POST" action="${props.action}">
        <input type="hidden" name="_csrf" value="${props.csrfToken}" />
        <input type="hidden" name="accept" value="false" />
        <button type="submit" class="deny">Refuser</button>
      </form>
      <form method="POST" action="${props.action}">
        <input type="hidden" name="_csrf" value="${props.csrfToken}" />
        <input type="hidden" name="accept" value="true" />
        <button type="submit" class="allow">Autoriser</button>
      </form>
    </div>
  `;
  return renderLayout({ branding: props.branding, title, maxWidth: 440, bodyHtml });
}
