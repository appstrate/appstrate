// SPDX-License-Identifier: Apache-2.0

import type { BillingEmailType, BillingEmailPropsMap } from "./types.ts";
import { renderBillingEmail } from "./registry.ts";
import { logger } from "../logger.ts";
import { getAppUrl } from "../platform.ts";
import { billingSettingsUrl } from "./layout.ts";

// Injected by the module's init() — platform provides these
let _sendMail: ((to: string, subject: string, html: string) => Promise<void>) | null = null;
let _getRecipients: ((orgId: string) => Promise<string[]>) | null = null;
let _getOrgName: ((orgId: string) => Promise<string | null>) | null = null;
let _getOrgSlug: ((orgId: string) => Promise<string | null>) | null = null;

export function initBillingEmail(deps: {
  sendMail: (to: string, subject: string, html: string) => Promise<void>;
  /**
   * Who this org's billing mail goes to — `resolveBillingRecipients` in
   * production. Injected rather than imported so the rendering half of this
   * module stays testable without a database.
   */
  getRecipients: (orgId: string) => Promise<string[]>;
  /** A required member of the workspace `ModuleInitContext`. */
  getOrgName: (orgId: string) => Promise<string | null>;
  /** A required member of the workspace `ModuleInitContext`: the org's billing page names it. */
  getOrgSlug: (orgId: string) => Promise<string | null>;
}): void {
  _sendMail = deps.sendMail;
  _getRecipients = deps.getRecipients;
  _getOrgName = deps.getOrgName;
  _getOrgSlug = deps.getOrgSlug;
}

/**
 * The absolute address of an org's billing page, for an email's call to action, or `null` when
 * the org no longer exists (or the transport is not initialized): no page to send anyone to.
 * {@link sendBillingEmailToBillingPage} drops its email on `null`; the drop is logged here.
 */
async function orgBillingSettingsUrl(orgId: string): Promise<string | null> {
  if (!_getOrgSlug) {
    logger.warn("Billing email dropped: the email transport is not initialized", { orgId });
    return null;
  }
  const slug = await _getOrgSlug(orgId);
  if (!slug) {
    logger.warn("Billing email dropped: the organization has no billing page", { orgId });
    return null;
  }
  return billingSettingsUrl(getAppUrl(), slug);
}

/**
 * Best-effort org-name resolution — a failed lookup must never block the
 * billing email itself.
 */
async function resolveOrgName(
  getOrgName: (orgId: string) => Promise<string | null>,
  orgId: string,
): Promise<string | null> {
  try {
    return await getOrgName(orgId);
  } catch (err) {
    logger.warn("Failed to resolve org name for billing email", { err, orgId });
    return null;
  }
}

/**
 * Render and send a billing email to the org's billing recipients
 * (`emails/recipients.ts` decides who they are).
 * Fire-and-forget — errors are logged, never thrown.
 */
export function sendBillingEmail<T extends BillingEmailType>(
  orgId: string,
  type: T,
  props: BillingEmailPropsMap[T],
): void {
  if (!_sendMail || !_getRecipients || !_getOrgName) {
    logger.debug("Billing email skipped — transport not initialized", { type, orgId });
    return;
  }

  const sendMail = _sendMail;
  const getEmails = _getRecipients;
  const getOrgName = _getOrgName;

  void (async () => {
    try {
      const [emails, orgName] = await Promise.all([
        getEmails(orgId),
        resolveOrgName(getOrgName, orgId),
      ]);
      const { subject, html } = renderBillingEmail(type, props, { orgName });

      // One recipient's transport failure must not cancel the others', so the
      // fan-out settles rather than racing to the first rejection. The
      // platform's mailer logs and settles on its own; a module-supplied one
      // may reject, and that rejection is reported here instead of surfacing
      // as an unhandled one.
      const results = await Promise.allSettled(emails.map((to) => sendMail(to, subject, html)));
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      for (const failure of failures) {
        logger.error("Billing email delivery failed", {
          err: failure.reason,
          type,
          orgId,
        });
      }

      logger.debug("Billing email sent", {
        type,
        orgId,
        recipientCount: emails.length,
        failureCount: failures.length,
      });
    } catch (err) {
      logger.error("Failed to send billing email", {
        err,
        type,
        orgId,
      });
    }
  })();
}

/**
 * {@link sendBillingEmail} for an email whose call to action is the org's billing page: `props`
 * receives that page's absolute address. An org with no billing page gets no email (the drop is
 * logged). Fire-and-forget like {@link sendBillingEmail} — errors are logged, never thrown.
 */
export function sendBillingEmailToBillingPage<T extends BillingEmailType>(
  orgId: string,
  type: T,
  props: (billingUrl: string) => BillingEmailPropsMap[T],
): void {
  void orgBillingSettingsUrl(orgId)
    .then((billingUrl) => {
      if (billingUrl) sendBillingEmail(orgId, type, props(billingUrl));
    })
    .catch((err) => logger.error("Failed to send billing email", { err, type, orgId }));
}
