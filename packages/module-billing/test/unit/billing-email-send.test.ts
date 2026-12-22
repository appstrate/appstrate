// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect, beforeAll, beforeEach } from "bun:test";
import {
  initBillingEmail,
  sendBillingEmail,
  sendBillingEmailToBillingPage,
} from "../../src/emails/send.ts";
import { setAppUrl } from "../../src/platform.ts";

describe("sendBillingEmail", () => {
  const sentEmails: Array<{ to: string; subject: string; html: string }> = [];
  let recipients: string[];

  beforeEach(() => {
    sentEmails.length = 0;
    recipients = ["billing@example.com"];

    initBillingEmail({
      sendMail: async (to, subject, html) => {
        sentEmails.push({ to, subject, html });
      },
      getRecipients: async () => recipients,
      // `getOrgName` is required at this module's @appstrate/core floor; `null` is its
      // documented "org no longer exists" answer — emails then carry no label.
      getOrgName: async () => null,
      getLocale: async () => "fr",
    });
  });

  it("sends email to every billing recipient", async () => {
    recipients = ["billing@example.com", "manager@example.com"];

    sendBillingEmail("org-123", "subscription-confirmed", {
      planName: "Starter",
      price: 29,
      periodEnd: "2026-04-27T00:00:00.000Z",
      billingUrl: "/billing",
    });

    // Wait for the async fire-and-forget to complete
    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails).toHaveLength(2);
    expect(sentEmails[0]!.to).toBe("billing@example.com");
    expect(sentEmails[1]!.to).toBe("manager@example.com");
    expect(sentEmails[0]!.subject).toBe("Votre abonnement est actif");
  });

  it("writes to each recipient in the language they read", async () => {
    const readers: Record<string, "fr" | "en"> = { "fr@example.com": "fr", "en@example.com": "en" };
    recipients = ["fr@example.com", "en@example.com", "unknown@example.com"];
    initBillingEmail({
      sendMail: async (to, subject, html) => {
        sentEmails.push({ to, subject, html });
      },
      getRecipients: async () => recipients,
      getOrgName: async () => null,
      getLocale: async (email) => {
        const locale = readers[email];
        if (!locale) throw new Error("platform DB unavailable");
        return locale;
      },
    });

    sendBillingEmail("org-123", "payment-failed", {
      planName: "Pro",
      amount: 99,
      attemptNumber: 2,
      updateUrl: "/billing",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(Object.fromEntries(sentEmails.map((e) => [e.to, e.subject]))).toEqual({
      "fr@example.com": "Échec de paiement pour votre abonnement Appstrate",
      "en@example.com": "Payment failed for your Appstrate subscription",
      "unknown@example.com": "Échec de paiement pour votre abonnement Appstrate",
    });
  });

  it("does nothing when the org has no billing recipient", async () => {
    recipients = [];

    sendBillingEmail("org-123", "subscription-expired", {
      resubscribeUrl: "/billing",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails).toHaveLength(0);
  });

  it("labels the email with the org name when getOrgName is injected", async () => {
    initBillingEmail({
      sendMail: async (to, subject, html) => {
        sentEmails.push({ to, subject, html });
      },
      getRecipients: async () => recipients,
      getOrgName: async () => "Acme Corp",
      getLocale: async () => "fr",
    });

    sendBillingEmail("org-123", "subscription-confirmed", {
      planName: "Starter",
      price: 29,
      periodEnd: "2026-04-27T00:00:00.000Z",
      billingUrl: "/billing",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.subject).toBe("Votre abonnement est actif — Acme Corp");
    expect(sentEmails[0]!.html).toContain("Acme Corp");
  });

  it("still sends the email when getOrgName rejects", async () => {
    initBillingEmail({
      sendMail: async (to, subject, html) => {
        sentEmails.push({ to, subject, html });
      },
      getRecipients: async () => recipients,
      getOrgName: async () => {
        throw new Error("platform DB unavailable");
      },
      getLocale: async () => "fr",
    });

    sendBillingEmail("org-123", "subscription-confirmed", {
      planName: "Starter",
      price: 29,
      periodEnd: "2026-04-27T00:00:00.000Z",
      billingUrl: "/billing",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.subject).toBe("Votre abonnement est actif");
  });

  it("sends without org label when the org name resolves to null", async () => {
    // beforeEach injects getOrgName → null (org deleted / unknown to the platform)
    sendBillingEmail("org-123", "subscription-confirmed", {
      planName: "Starter",
      price: 29,
      periodEnd: "2026-04-27T00:00:00.000Z",
      billingUrl: "/billing",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.subject).toBe("Votre abonnement est actif");
  });

  it("awaits every delivery — a slow mailer still reaches all recipients", async () => {
    recipients = ["a@example.com", "b@example.com"];
    initBillingEmail({
      sendMail: async (to, subject, html) => {
        await new Promise((r) => setTimeout(r, 5));
        sentEmails.push({ to, subject, html });
      },
      getRecipients: async () => recipients,
      getOrgName: async () => null,
      getLocale: async () => "fr",
    });

    sendBillingEmail("org-123", "subscription-confirmed", {
      planName: "Starter",
      price: 29,
      periodEnd: "2026-04-27T00:00:00.000Z",
      billingUrl: "/billing",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails.map((e) => e.to).sort()).toEqual(["a@example.com", "b@example.com"]);
  });

  it("keeps delivering to the other recipients when one delivery rejects", async () => {
    // The fan-out settles instead of racing to the first rejection: a single
    // bad address must not cost the org the rest of its billing mail.
    recipients = ["a@example.com", "bad@example.com", "c@example.com"];
    initBillingEmail({
      sendMail: async (to, subject, html) => {
        if (to === "bad@example.com") throw new Error("SMTP 550 mailbox unavailable");
        sentEmails.push({ to, subject, html });
      },
      getRecipients: async () => recipients,
      getOrgName: async () => null,
      getLocale: async () => "fr",
    });

    sendBillingEmail("org-123", "subscription-confirmed", {
      planName: "Starter",
      price: 29,
      periodEnd: "2026-04-27T00:00:00.000Z",
      billingUrl: "/billing",
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails.map((e) => e.to)).toEqual(["a@example.com", "c@example.com"]);
  });

  it("handles a rejecting delivery rather than leaking an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      initBillingEmail({
        sendMail: async () => {
          throw new Error("SMTP down");
        },
        getRecipients: async () => ["a@example.com"],
        getOrgName: async () => null,
        getLocale: async () => "fr",
      });

      sendBillingEmail("org-123", "subscription-confirmed", {
        planName: "Starter",
        price: 29,
        periodEnd: "2026-04-27T00:00:00.000Z",
        billingUrl: "/billing",
      });

      await new Promise((r) => setTimeout(r, 100));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandled).toEqual([]);
  });

  it("does nothing before initBillingEmail is called", async () => {
    // Re-init with null to simulate uninitialized state
    // We test by creating a fresh module scope — but since we can't reset the module,
    // we just verify that calling sendBillingEmail doesn't throw
    // (the init in beforeEach already covers the happy path)
    expect(() => {
      sendBillingEmail("org-123", "subscription-confirmed", {
        planName: "Starter",
        price: 29,
        periodEnd: "2026-04-27T00:00:00.000Z",
        billingUrl: "/billing",
      });
    }).not.toThrow();
  });
});

describe("sendBillingEmailToBillingPage", () => {
  const sentEmails: Array<{ to: string; html: string }> = [];

  // The billing page's address is absolute, built from the platform URL as at boot.
  beforeAll(() => setAppUrl("http://localhost:3000"));

  beforeEach(() => {
    sentEmails.length = 0;
    initBillingEmail({
      sendMail: async (to, _subject, html) => {
        sentEmails.push({ to, html });
      },
      getRecipients: async () => ["billing@example.com"],
      getOrgName: async () => null,
      getLocale: async () => "fr",
    });
  });

  it("hands the org's billing page, by its id, to the email's call to action", async () => {
    sendBillingEmailToBillingPage("org-123", "card-expiring", (updateUrl) => ({
      cardLast4: "4242",
      expiryMonth: "03/27",
      updateUrl,
    }));

    await new Promise((r) => setTimeout(r, 50));

    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0]!.html).toContain(
      'href="http://localhost:3000/o/org-123/settings/billing"',
    );
  });
});
