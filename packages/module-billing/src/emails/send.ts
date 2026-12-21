// SPDX-License-Identifier: Apache-2.0

import type {
  BillingEmailInput,
  BillingEmailPropsMap,
  BillingEmailType,
  SupportedLocale,
} from "./types.ts";
import { renderBillingEmail } from "./registry.ts";
import { logger } from "../logger.ts";
import { getAppUrl } from "../platform.ts";
import { billingSettingsUrl } from "./layout.ts";

// Injected by the module's init() — platform provides these
let _sendMail: ((to: string, subject: string, html: string) => Promise<void>) | null = null;
let _getRecipients: ((orgId: string) => Promise<string[]>) | null = null;
let _getOrgName: ((orgId: string) => Promise<string | null>) | null = null;
let _getLocale: ((email: string) => Promise<SupportedLocale>) | null = null;

/** The language of a recipient whose own cannot be read: the platform's for its account emails. */
const DEFAULT_LOCALE: SupportedLocale = "fr";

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
  /** The language a recipient reads. */
  getLocale: (email: string) => Promise<SupportedLocale>;
}): void {
  _sendMail = deps.sendMail;
  _getRecipients = deps.getRecipients;
  _getOrgName = deps.getOrgName;
  _getLocale = deps.getLocale;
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

/** The language `email` reads; a failed lookup must never block the billing email itself. */
async function resolveLocale(
  getLocale: (email: string) => Promise<SupportedLocale>,
  email: string,
): Promise<SupportedLocale> {
  try {
    return await getLocale(email);
  } catch (err) {
    logger.warn("Failed to resolve a billing recipient's language", { err });
    return DEFAULT_LOCALE;
  }
}

/**
 * Render and send a billing email to the org's billing recipients
 * (`emails/recipients.ts` decides who they are), each in their own language.
 * Fire-and-forget — errors are logged, never thrown.
 */
export function sendBillingEmail<T extends BillingEmailType>(
  orgId: string,
  type: T,
  props: BillingEmailInput<T>,
): void {
  if (!_sendMail || !_getRecipients || !_getOrgName || !_getLocale) {
    logger.debug("Billing email skipped — transport not initialized", { type, orgId });
    return;
  }

  const sendMail = _sendMail;
  const getEmails = _getRecipients;
  const getOrgName = _getOrgName;
  const getLocale = _getLocale;

  void (async () => {
    try {
      const [emails, orgName] = await Promise.all([
        getEmails(orgId),
        resolveOrgName(getOrgName, orgId),
      ]);
      const deliver = async (to: string): Promise<void> => {
        const localized = {
          ...props,
          locale: await resolveLocale(getLocale, to),
        } as BillingEmailPropsMap[T];
        const { subject, html } = renderBillingEmail(type, localized, { orgName });
        await sendMail(to, subject, html);
      };

      // One recipient's transport failure must not cancel the others', so the
      // fan-out settles rather than racing to the first rejection. The
      // platform's mailer logs and settles on its own; a module-supplied one
      // may reject, and that rejection is reported here instead of surfacing
      // as an unhandled one.
      const results = await Promise.allSettled(emails.map(deliver));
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
 * {@link sendBillingEmail} for an email whose call to action is the org's billing page, whose
 * address `props` receives. Fire-and-forget.
 */
export function sendBillingEmailToBillingPage<T extends BillingEmailType>(
  orgId: string,
  type: T,
  props: (billingUrl: string) => BillingEmailInput<T>,
): void {
  try {
    sendBillingEmail(orgId, type, props(billingSettingsUrl(getAppUrl(), orgId)));
  } catch (err) {
    logger.error("Failed to send billing email", { err, type, orgId });
  }
}
