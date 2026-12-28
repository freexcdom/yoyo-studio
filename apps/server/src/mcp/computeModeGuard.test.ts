import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  computeModeDelegationRejectionMessage,
  computeModeProviderConstraint,
  computeModeRequestedTargetViolation,
  isDriverAllowedByComputeMode,
  isProviderAllowedByComputeMode,
  singleVendorComputeModeDriver,
  type ComputeModeGuardSettings,
} from "./computeModeGuard.ts";

const providers = [
  {
    instanceId: ProviderInstanceId.make("antigravity"),
    driver: ProviderDriverKind.make("antigravity"),
  },
  {
    instanceId: ProviderInstanceId.make("antigravity-2"),
    driver: ProviderDriverKind.make("antigravity"),
  },
  { instanceId: ProviderInstanceId.make("codex"), driver: ProviderDriverKind.make("codex") },
  {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
  },
] as const;

describe("computeModeGuard", () => {
  it("allows every provider in mixed mode", () => {
    const settings: ComputeModeGuardSettings = { computeMode: "mixed", computeModeProfiles: {} };
    assert.isNull(singleVendorComputeModeDriver(settings.computeMode));
    for (const provider of providers) {
      assert.isTrue(isProviderAllowedByComputeMode(settings, provider));
      assert.isNull(computeModeProviderConstraint(settings, provider));
      assert.isNull(
        computeModeRequestedTargetViolation(settings, {
          providers,
          requestedInstanceId: provider.instanceId,
          requestedDriver: provider.driver,
        }),
      );
    }
  });

  it("blocks non-antigravity providers in google_only unless explicitly configured in computeModeProfiles", () => {
    const defaultGoogleOnly: ComputeModeGuardSettings = {
      computeMode: "google_only",
      computeModeProfiles: {
        google_only: {
          review: { providerInstanceId: "antigravity", model: "gemini-helium", effort: "xhigh" },
        },
      },
    };
    assert.isTrue(isProviderAllowedByComputeMode(defaultGoogleOnly, providers[0]));
    assert.isTrue(isProviderAllowedByComputeMode(defaultGoogleOnly, providers[1]));
    assert.isFalse(isProviderAllowedByComputeMode(defaultGoogleOnly, providers[2]));
    assert.isFalse(isProviderAllowedByComputeMode(defaultGoogleOnly, providers[3]));

    const codexConstraint = computeModeProviderConstraint(defaultGoogleOnly, providers[2]);
    assert.isNotNull(codexConstraint);
    assert.include(codexConstraint!, "google_only");
    assert.include(codexConstraint!, "gemini-helium");
    assert.include(codexConstraint!, "xhigh");

    const codexViolation = computeModeRequestedTargetViolation(defaultGoogleOnly, {
      providers,
      requestedInstanceId: "codex",
    });
    assert.isNotNull(codexViolation);
    assert.include(codexViolation!, "google_only");
    assert.include(codexViolation!, "gemini-helium");

    const driverOnlyViolation = computeModeRequestedTargetViolation(defaultGoogleOnly, {
      providers,
      requestedDriver: ProviderDriverKind.make("codex"),
    });
    assert.isNotNull(driverOnlyViolation);
    assert.include(driverOnlyViolation!, 'driver "codex"');

    // Custom google_only review slot on claudeAgent allows claudeAgent while still blocking codex.
    const customReviewGoogleOnly: ComputeModeGuardSettings = {
      computeMode: "google_only",
      computeModeProfiles: {
        google_only: {
          review: { providerInstanceId: "claudeAgent", model: "claude-opus-5-5", effort: "high" },
        },
      },
    };
    assert.isTrue(isProviderAllowedByComputeMode(customReviewGoogleOnly, providers[3]));
    assert.isFalse(isProviderAllowedByComputeMode(customReviewGoogleOnly, providers[2]));
    assert.isNull(
      computeModeRequestedTargetViolation(customReviewGoogleOnly, {
        providers,
        requestedDriver: ProviderDriverKind.make("claudeAgent"),
      }),
    );
  });

  it("blocks non-codex providers in codex_only and formats corrective rejection messages", () => {
    const codexOnly: ComputeModeGuardSettings = {
      computeMode: "codex_only",
      computeModeProfiles: {},
    };
    assert.isTrue(isProviderAllowedByComputeMode(codexOnly, providers[2]));
    assert.isFalse(isProviderAllowedByComputeMode(codexOnly, providers[0]));
    const rejection = computeModeDelegationRejectionMessage(codexOnly, {
      providerInstanceId: "antigravity",
      driverKind: "antigravity",
    });
    assert.include(rejection, 'Global compute mode is "codex_only"');
    assert.include(rejection, "gpt-6.3-astra");
    assert.include(rejection, 'switch global compute mode to "mixed"');
  });

  it("formats tool-specific retry guidance and evaluates driver allowlists accurately", () => {
    const googleOnly: ComputeModeGuardSettings = {
      computeMode: "google_only",
      computeModeProfiles: {
        google_only: {
          review: { providerInstanceId: "claude-work", model: "claude-opus-5-5", effort: "high" },
        },
      },
      providerInstances: {
        [ProviderInstanceId.make("claude-work")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
        },
      },
    };
    assert.isTrue(
      isDriverAllowedByComputeMode(googleOnly, ProviderDriverKind.make("antigravity"), providers),
    );
    assert.isTrue(
      isDriverAllowedByComputeMode(googleOnly, ProviderDriverKind.make("claudeAgent"), providers),
    );
    assert.isFalse(
      isDriverAllowedByComputeMode(googleOnly, ProviderDriverKind.make("codex"), providers),
    );

    const launchRejection = computeModeDelegationRejectionMessage(googleOnly, {
      providerInstanceId: "codex",
      driverKind: "codex",
      action: "t3_thread_launch",
    });
    assert.include(launchRejection, "Re-issue using an allowed provider instead.");
    assert.notInclude(launchRejection, "Re-issue delegate_task");

    const sendRejection = computeModeDelegationRejectionMessage(googleOnly, {
      providerInstanceId: "codex",
      driverKind: "codex",
      action: "t3_thread_send",
    });
    assert.include(sendRejection, "Start a new delegate_task using an allowed provider instead.");
  });
});
