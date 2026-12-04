// SPDX-License-Identifier: Apache-2.0

/** The modal parameter of the connect dialog: its value is the auth key. */
export const CONNECT_SCOPES_PARAM = "connectScopes";

/** The request a member answers (`?connectionRequest=<id>`): it leaves the URL with the dialog. */
export const CONNECTION_REQUEST_PARAM = "connectionRequest";

export const CONNECT_SCOPES_COMPANIONS: readonly string[] = [CONNECTION_REQUEST_PARAM];

/** `search` (a location's, `?` optional) opening the connect dialog on one request; the rest of it is kept. */
export function connectRequestParams(search: string, authKey: string, requestId: string) {
  const params = new URLSearchParams(search);
  params.set(CONNECT_SCOPES_PARAM, authKey);
  params.set(CONNECTION_REQUEST_PARAM, requestId);
  return params;
}
