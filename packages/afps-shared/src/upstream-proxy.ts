// Copyright 2025-2026 Appstrate
// SPDX-License-Identifier: Apache-2.0

/**
 * The instance's upstream egress proxy (`PROXY_URL`): one rule, applied by the
 * platform's env schema at boot and by the sidecar at its own start, so a value
 * one side accepts the other never refuses.
 *
 * Only `http://[user:pass@]host[:port]` is supported: the sidecar speaks plain
 * TCP to the proxy (absolute-form requests and `CONNECT`), so an `https:` or
 * `socks*:` proxy would be spoken to in the wrong protocol. A refusal reason
 * never quotes the value: it can carry the proxy's credentials.
 */

export interface UpstreamProxy {
  /** Hostname or IP, IPv6 unbracketed: what a socket connects to. */
  host: string;
  port: number;
  /** `http://host:port`, never the credentials. */
  origin: string;
  /** `Basic …` from the URL's percent-decoded userinfo; null without one. */
  authorization: string | null;
}

type UpstreamProxyParse = { ok: true; proxy: UpstreamProxy | null } | { ok: false; reason: string };

/** Absent, empty or whitespace-only → no proxy (`proxy: null`). */
export function parseUpstreamProxyUrl(raw: string | undefined): UpstreamProxyParse {
  const value = raw?.trim() ?? "";
  if (value === "") return { ok: true, proxy: null };
  const url = URL.parse(value);
  if (!url) return refuse("is not a valid URL");
  if (url.protocol !== "http:") {
    return refuse(
      "must use the http:// scheme (https://, socks and other schemes are not supported)",
    );
  }
  if (url.hostname === "") return refuse("has no host");
  if (url.port === "0") return refuse("port must be between 1 and 65535");
  if (url.pathname !== "/") return refuse("must not carry a path");
  if (url.search !== "") return refuse("must not carry a query");
  if (url.hash !== "") return refuse("must not carry a fragment");

  let authorization: string | null = null;
  if (url.username !== "" || url.password !== "") {
    let user: string;
    let password: string;
    try {
      user = decodeURIComponent(url.username);
      password = decodeURIComponent(url.password);
    } catch {
      return refuse("credentials are not valid percent-encoding");
    }
    // RFC 7617: the user-id of Basic credentials cannot contain a colon.
    if (user.includes(":")) return refuse("user name must not contain ':'");
    authorization = `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
  }

  const port = url.port === "" ? 80 : Number(url.port);
  return {
    ok: true,
    proxy: {
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port,
      origin: `http://${url.host}`,
      authorization,
    },
  };
}

function refuse(reason: string): UpstreamProxyParse {
  return { ok: false, reason };
}
