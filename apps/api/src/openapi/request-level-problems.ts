// SPDX-License-Identifier: Apache-2.0

/**
 * The refusals a request-level middleware answers ahead of any operation. The API description
 * lists them once (`info.ts`), no operation declares them, and the test harness's response
 * contract (`test/helpers/response-validation.ts`) accepts them on every operation.
 */
export const REQUEST_LEVEL_PROBLEMS = [
  {
    status: 400,
    code: "nul_in_url",
    when: "the path or a query parameter holds a NUL character (`%00`); `param` names the parameter",
  },
  {
    status: 400,
    code: "idempotency_not_supported",
    when: "an unsafe method carries `Idempotency-Key` and the operation does not declare it (see Idempotency)",
  },
  {
    status: 400,
    code: "header_not_allowed",
    when: "`Appstrate-User` comes with a credential other than an API key, or on a realtime stream",
  },
  {
    status: 400,
    code: "invalid_end_user_id",
    when: "`Appstrate-User` is not an `eu_` id",
  },
  {
    status: 400,
    code: "invalid_api_version",
    when: "`Appstrate-Version` is not a `YYYY-MM-DD` date",
  },
  {
    status: 400,
    code: "unsupported_api_version",
    when: "`Appstrate-Version`, or the version the organization pinned, is not one this instance serves",
  },
  {
    status: 400,
    code: "invalid_view_as",
    when: "`X-View-As` does not follow its grammar",
  },
  {
    status: 400,
    code: "view_as_unsupported",
    when: "`X-View-As` comes with a credential that cannot carry a preview",
  },
  {
    status: 403,
    code: "invalid_end_user",
    when: "the end-user of `Appstrate-User` does not exist in the space of the API key",
  },
  {
    status: 403,
    code: "view_as_forbidden",
    when: "the caller may not preview a role in this organization",
  },
  {
    status: 404,
    code: "view_as_not_found",
    when: "`X-View-As` names a space or a custom role that does not exist",
  },
  {
    status: 413,
    code: "payload_too_large",
    when: "the body exceeds the instance's limit (`API_BODY_LIMIT_BYTES`)",
  },
  {
    status: 500,
    code: "internal_error",
    when: "the platform failed; quote the `Request-Id` when you report it",
  },
  {
    status: 503,
    code: "starting",
    when: "the instance is booting",
  },
  {
    status: 503,
    code: "shutting_down",
    when: "an unsafe method reaches an instance that is stopping; retry after `Retry-After`. The calls of the runs it is finishing are served until the last seconds",
  },
] as const;

/** Is this answer a request-level refusal, that no operation declares? */
export function isRequestLevelProblem(status: number, code: unknown): boolean {
  return REQUEST_LEVEL_PROBLEMS.some((p) => p.status === status && p.code === code);
}
