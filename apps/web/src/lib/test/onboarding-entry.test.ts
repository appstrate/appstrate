// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  createStepRedirect,
  createStepView,
  lastOpenedOrg,
  onboardingNeighbours,
  onboardingStepPath,
  onboardingSteps,
  orgLessEntry,
  waitingStepRedirect,
} from "../onboarding-entry.ts";

describe("orgLessEntry", () => {
  it("sends a user who may create an organization to the creation form", () => {
    // Includes a platform admin on a closed instance: the server accepts them.
    expect(orgLessEntry(true)).toBe("/onboarding/create");
  });

  it("sends everyone else to the waiting page, never to a form the server refuses", () => {
    expect(orgLessEntry(false)).toBe("/onboarding/waiting");
  });
});

describe("createStepRedirect", () => {
  const closed = { canCreateOrg: false };

  it("leaves the form to a user who may create, wherever they come from", () => {
    expect(
      createStepRedirect({ canCreateOrg: true, hasOrg: false, fromSwitcher: false }),
    ).toBeNull();
    expect(createStepRedirect({ canCreateOrg: true, hasOrg: true, fromSwitcher: true })).toBeNull();
  });

  it("turns away an org-less user who may not create", () => {
    expect(createStepRedirect({ ...closed, hasOrg: false, fromSwitcher: false })).toBe(
      "/onboarding/waiting",
    );
  });

  it("turns away a member asking the switcher for another organization", () => {
    expect(createStepRedirect({ ...closed, hasOrg: true, fromSwitcher: true })).toBe("/");
  });

  it("does not pre-empt the onboarding of an existing organization", () => {
    // The bootstrap owner of a closed instance: has the org, may not create
    // another, and must still be moved on to the model step by the page.
    expect(createStepRedirect({ ...closed, hasOrg: true, fromSwitcher: false })).toBeNull();
  });
});

describe("waitingStepRedirect", () => {
  it("keeps an org-less user who may not create one on the waiting page", () => {
    expect(waitingStepRedirect({ canCreateOrg: false, hasOrg: false })).toBeNull();
  });

  it("sends a member of an organization back to the app, whatever they may create", () => {
    // They are not waiting for an invitation, and the page offers only a sign-out.
    expect(waitingStepRedirect({ canCreateOrg: false, hasOrg: true })).toBe("/");
    expect(waitingStepRedirect({ canCreateOrg: true, hasOrg: true })).toBe("/");
  });

  it("sends an org-less platform admin to the creation form", () => {
    expect(waitingStepRedirect({ canCreateOrg: true, hasOrg: false })).toBe("/onboarding/create");
  });
});

describe("createStepView", () => {
  const arrival = {
    loading: false,
    hasOrg: false,
    fromSwitcher: false,
    canCreateOrg: true,
    invitationsLoading: false,
    invitationCount: 0,
    createInstead: false,
  };

  it("draws the form for an account with no organization and no invitation", () => {
    expect(createStepView(arrival)).toBe("form");
  });

  it("holds the form back until the organizations, then the invitations, are read", () => {
    expect(createStepView({ ...arrival, loading: true })).toBe("skeleton");
    expect(createStepView({ ...arrival, invitationsLoading: true })).toBe("skeleton");
  });

  it("draws the invitations before the form, until the account chooses to create", () => {
    expect(createStepView({ ...arrival, invitationCount: 2 })).toBe("invitations");
    expect(createStepView({ ...arrival, invitationCount: 2, createInstead: true })).toBe("form");
  });

  it("keeps the invitations drawn while a join adds the organization", () => {
    // The join opens the app itself: moving on to the next step would race it.
    expect(createStepView({ ...arrival, invitationCount: 1, hasOrg: true })).toBe("invitations");
  });

  it("moves an account that already has an organization on to the next step", () => {
    expect(createStepView({ ...arrival, hasOrg: true })).toBe("next");
    // Created its own organization from the invitations screen.
    expect(
      createStepView({ ...arrival, hasOrg: true, invitationCount: 1, createInstead: true }),
    ).toBe("next");
  });

  it("gives the switcher the form whatever the account's invitations", () => {
    const switcher = { ...arrival, fromSwitcher: true, hasOrg: true, invitationCount: 1 };
    expect(createStepView(switcher)).toBe("form");
    expect(createStepView({ ...switcher, loading: true })).toBe("form");
    // A closed instance may turn the switcher away: nothing is drawn before that is known.
    expect(createStepView({ ...switcher, loading: true, canCreateOrg: false })).toBe("skeleton");
  });
});

describe("onboarding steps", () => {
  it("lists the plan step only with billing", () => {
    expect(onboardingSteps(true)).toEqual(["create", "plan", "model", "members", "done"]);
    expect(onboardingSteps(false)).toEqual(["create", "model", "members", "done"]);
  });

  it("names no organization for the create step and the organization for the others", () => {
    expect(onboardingStepPath("create", null)).toBe("/onboarding/create");
    expect(onboardingStepPath("create", "acme")).toBe("/onboarding/create");
    expect(onboardingStepPath("model", "acme")).toBe("/o/acme/onboarding/model");
    expect(onboardingStepPath("model", null)).toBeNull();
  });

  it("moves between steps in the organization the address names", () => {
    const steps = onboardingSteps(true);
    expect(onboardingNeighbours(steps, "plan", "acme")).toEqual({
      next: "/o/acme/onboarding/model",
      prev: "/onboarding/create",
    });
    expect(onboardingNeighbours(steps, "members", "acme")).toEqual({
      next: "/o/acme/onboarding/done",
      prev: "/o/acme/onboarding/model",
    });
    expect(onboardingNeighbours(steps, "done", "acme").next).toBeNull();
  });

  it("opens the organization just created from the create step, which names none itself", () => {
    expect(onboardingNeighbours(onboardingSteps(true), "create", "new-org").next).toBe(
      "/o/new-org/onboarding/plan",
    );
    expect(onboardingNeighbours(onboardingSteps(false), "create", "new-org").next).toBe(
      "/o/new-org/onboarding/model",
    );
    expect(onboardingNeighbours(onboardingSteps(false), "create", null)).toEqual({
      next: null,
      prev: null,
    });
  });

  it("knows no neighbour of a step the flow does not list", () => {
    expect(onboardingNeighbours(onboardingSteps(false), "plan", "acme")).toEqual({
      next: null,
      prev: null,
    });
  });
});

describe("lastOpenedOrg", () => {
  const orgs = [{ id: "a" }, { id: "b" }];
  it("prefers the last one opened, else the first", () => {
    expect(lastOpenedOrg(orgs, "b")).toEqual({ id: "b" });
    expect(lastOpenedOrg(orgs, "gone")).toEqual({ id: "a" });
    expect(lastOpenedOrg(orgs, null)).toEqual({ id: "a" });
    expect(lastOpenedOrg([], null)).toBeUndefined();
  });
});
