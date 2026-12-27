import { useMemo } from "react";
import {
  ALWAYS_HEAVY_TOKEN_THRESHOLD,
  HEAVY_THREAD_TOKEN_THRESHOLD,
  isOpenCodeProvider,
} from "@opencode-preflight/shared";

export type PreFlightTriggerReason =
  | "provider-switch"
  | "heavy-thread"
  | "model-429"
  | "budget-exceeded"
  | "manual"
  | "none";

export interface PreFlightTriggerInput {
  activeProvider: string;
  previousProvider?: string | null;
  estimatedThreadTokens: number;
  coldCache: boolean;
  selectedModelInCooldown: boolean;
  budgetExceeded?: boolean;
  manualTrigger?: boolean;
}

export interface PreFlightTriggerResult {
  trigger: boolean;
  reason: PreFlightTriggerReason;
}

/**
 * Pure decision function for whether sending a prompt should open the Pre-Flight modal.
 *
 * Hard invariant: NEVER triggers when activeProvider is not OpenCode (e.g. Antigravity is 100% untouched).
 */
export function shouldTriggerPreFlight(input: PreFlightTriggerInput): PreFlightTriggerResult {
  if (!isOpenCodeProvider(input.activeProvider)) {
    return { trigger: false, reason: "none" };
  }

  if (input.manualTrigger) {
    return { trigger: true, reason: "manual" };
  }

  if (input.selectedModelInCooldown) {
    return { trigger: true, reason: "model-429" };
  }

  if (input.budgetExceeded) {
    return { trigger: true, reason: "budget-exceeded" };
  }

  if (
    typeof input.previousProvider === "string" &&
    input.previousProvider.trim().length > 0 &&
    !isOpenCodeProvider(input.previousProvider)
  ) {
    return { trigger: true, reason: "provider-switch" };
  }

  if (
    input.estimatedThreadTokens >= ALWAYS_HEAVY_TOKEN_THRESHOLD ||
    (input.estimatedThreadTokens >= HEAVY_THREAD_TOKEN_THRESHOLD && input.coldCache)
  ) {
    return { trigger: true, reason: "heavy-thread" };
  }

  return { trigger: false, reason: "none" };
}

export function usePreFlightTrigger(input: PreFlightTriggerInput): PreFlightTriggerResult {
  return useMemo(
    () => shouldTriggerPreFlight(input),
    [
      input.activeProvider,
      input.previousProvider,
      input.estimatedThreadTokens,
      input.coldCache,
      input.selectedModelInCooldown,
      input.budgetExceeded,
      input.manualTrigger,
    ],
  );
}
