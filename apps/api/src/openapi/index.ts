// SPDX-License-Identifier: Apache-2.0

/**
 * OpenAPI 3.1 specification for the Appstrate API.
 *
 * Core paths are assembled statically. Module-owned paths are contributed
 * dynamically via `openApiPaths()` — they only appear when the module is
 * loaded.
 *
 * Call `buildOpenApiSpec()` after modules are initialized to get the
 * final spec with all module contributions merged in.
 */
import { openApiInfo } from "./info.ts";
import { runListRowSchema, schemas } from "./schemas.ts";
import { responses } from "./responses.ts";
import { parameters } from "./parameters.ts";
import { headers } from "./headers.ts";
import { securitySchemes } from "./security-schemes.ts";

// Path modules
import { healthPaths } from "./paths/health.ts";
import { authPaths } from "./paths/auth.ts";
import { agentsPaths } from "./paths/agents.ts";
import { runsPaths } from "./paths/runs.ts";
import { responsesPaths } from "./paths/responses.ts";
import { realtimePaths } from "./paths/realtime.ts";
import { schedulesPaths } from "./paths/schedules.ts";
import { integrationsPaths } from "./paths/integrations.ts";
import { orgIntegrationsPaths } from "./paths/org-integrations.ts";
import { orgPackagesPaths } from "./paths/org-packages.ts";
import { assistantPaths } from "./paths/assistant.ts";
import { connectionRequestsPaths } from "./paths/connection-requests.ts";
import { conversationsPaths } from "./paths/conversations.ts";
import { modelsPaths } from "./paths/models.ts";
import { modelConfigsPaths } from "./paths/model-configs.ts";
import { modelProviderCredentialsPaths } from "./paths/model-provider-credentials.ts";
import { modelProvidersOAuthPaths } from "./paths/model-providers-oauth.ts";
import { apiKeysPaths } from "./paths/api-keys.ts";
import { organizationsPaths } from "./paths/organizations.ts";
import { profilePaths } from "./paths/profile.ts";
import { mePaths } from "./paths/me.ts";
import { invitationsPaths } from "./paths/invitations.ts";
import { oauthClientMetadataPaths } from "./paths/oauth-client-metadata.ts";
import { internalPaths } from "./paths/internal.ts";
import { welcomePaths } from "./paths/welcome.ts";
import { metaPaths } from "./paths/meta.ts";
import { notificationsPaths } from "./paths/notifications.ts";
import { packagesPaths } from "./paths/packages.ts";
import { spacesPaths } from "./paths/spaces.ts";
import { rolesPaths } from "./paths/roles.ts";
import { endUsersPaths } from "./paths/end-users.ts";
import { uploadsPaths } from "./paths/uploads.ts";
import { filesPaths } from "./paths/files.ts";
import { adminStorageDeletionPaths } from "./paths/admin-storage-deletion.ts";
import { credentialProxyPaths } from "./paths/credential-proxy.ts";
import { connectionCallsPaths } from "./paths/connection-calls.ts";
import { llmProxyPaths } from "./paths/llm-proxy.ts";
import { libraryPaths } from "./paths/library.ts";

const corePaths = {
  ...healthPaths,
  ...authPaths,
  ...agentsPaths,
  ...runsPaths,
  ...responsesPaths,
  ...realtimePaths,
  ...schedulesPaths,
  ...integrationsPaths,
  ...orgIntegrationsPaths,
  ...orgPackagesPaths,
  ...assistantPaths,
  ...connectionRequestsPaths,
  ...conversationsPaths,
  ...modelsPaths,
  ...modelConfigsPaths,
  ...modelProviderCredentialsPaths,
  ...modelProvidersOAuthPaths,
  ...apiKeysPaths,
  ...organizationsPaths,
  ...profilePaths,
  ...mePaths,
  ...invitationsPaths,
  ...oauthClientMetadataPaths,
  ...internalPaths,
  ...welcomePaths,
  ...metaPaths,
  ...notificationsPaths,
  ...packagesPaths,
  ...spacesPaths,
  ...rolesPaths,
  ...endUsersPaths,
  ...uploadsPaths,
  ...filesPaths,
  ...adminStorageDeletionPaths,
  ...credentialProxyPaths,
  ...connectionCallsPaths,
  ...llmProxyPaths,
  ...libraryPaths,
};

const components = {
  securitySchemes,
  parameters,
  headers,
  schemas,
  responses,
};

/**
 * The refusals an operation owes to its context rather than to its handler: `401` when it requires
 * a credential (`security` other than `[]`, the document default included), the refusals of the
 * organization context when it takes `X-Org-Id`, those of the space context when it takes
 * `X-Space-Id`. A status the operation declares itself stays as declared.
 */
const CONTEXT_RESPONSES = [
  { status: "400", component: "ContextRequired", parameter: "XOrgId" },
  { status: "401", component: "Unauthorized", parameter: null },
  { status: "403", component: "Forbidden", parameter: "XOrgId" },
  { status: "404", component: "SpaceNotFound", parameter: "XSpaceId" },
] as const;

function withContextResponses<T extends Record<string, unknown>>(paths: T): T {
  const out: Record<string, unknown> = {};
  for (const [path, item] of Object.entries(paths)) {
    const pathItem = { ...(item as Record<string, unknown>) };
    for (const [verb, value] of Object.entries(pathItem)) {
      const operation = value as {
        security?: unknown[];
        parameters?: { $ref?: string }[];
        responses?: Record<string, unknown>;
      };
      if (!operation?.responses || operation.security?.length === 0) continue;
      const takes = (name: string) =>
        operation.parameters?.some((p) => p.$ref === `#/components/parameters/${name}`) ?? false;
      const responses = { ...operation.responses };
      for (const { status, component, parameter } of CONTEXT_RESPONSES) {
        if (status in responses || (parameter !== null && !takes(parameter))) continue;
        responses[status] = { $ref: `#/components/responses/${component}` };
      }
      // Integer-like keys enumerate in ascending order: the added statuses land in their place.
      pathItem[verb] = { ...operation, responses };
    }
    out[path] = pathItem;
  }
  return out as T;
}

/**
 * Build the final OpenAPI spec by merging core paths and schemas with module contributions.
 * Must be called after modules are initialized (or after static filesystem discovery
 * in build-time scripts).
 */
export function buildOpenApiSpec(
  modulePaths: Record<string, unknown> = {},
  moduleComponentSchemas: Record<string, unknown> = {},
  moduleTags: ReadonlyArray<{ name: string; description?: string }> = [],
) {
  return {
    ...openApiInfo,
    tags: [...openApiInfo.tags, ...moduleTags],
    paths: withContextResponses({
      ...corePaths,
      ...modulePaths,
    }),
    components: {
      ...components,
      schemas: {
        ...schemas,
        RunListRow: runListRowSchema,
        ...moduleComponentSchemas,
      },
    },
  } as const;
}
