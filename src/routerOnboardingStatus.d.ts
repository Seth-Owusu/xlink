export type RouterOnboardingStepState = "complete" | "active" | "pending";

export interface RouterOnboardingSteps {
  steps: Array<{
    id: "waiting" | "enrollment" | "wireguard" | "management";
    label: string;
    state: RouterOnboardingStepState;
  }>;
  installationFailure:
    | { state: "error"; message: string }
    | { state: "inactive"; message: null };
}

export function getRouterOnboardingSteps(input: {
  enrollmentStatus?: string | null;
  gatewayStatus?: string | null;
  managementStatus?: string | null;
  installationError?: string | null;
}): RouterOnboardingSteps;

export const routerOnboardingPollIntervalMs: number;

export function startRouterOnboardingPolling(
  refresh: () => void | Promise<void>,
  setIntervalImpl?: (callback: () => void, delayMs: number) => ReturnType<typeof setInterval>,
  clearIntervalImpl?: (intervalId: ReturnType<typeof setInterval>) => void,
): () => void;
