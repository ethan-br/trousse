const dismissedKey = "trousse.onboarding.dismissed";

type PreferenceStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function availableStorage(name: "localStorage" | "sessionStorage"): PreferenceStorage | undefined {
  try {
    return (globalThis as typeof globalThis & Partial<Record<typeof name, PreferenceStorage>>)[name];
  } catch {
    return undefined;
  }
}

export function persistOnboardingDismissed(workspace: string, storage = availableStorage("localStorage")): void {
  try {
    storage?.setItem(`${dismissedKey}:${workspace}`, "true");
  } catch {
    // The app also remembers the dismissal for the current visit.
  }
}

export function readOnboardingDismissed(
  workspace: string,
  storage = availableStorage("localStorage"),
  legacySession = availableStorage("sessionStorage"),
): boolean {
  try {
    if (storage?.getItem(`${dismissedKey}:${workspace}`) === "true") return true;
  } catch {
    // Try the prior version's session preference below.
  }

  try {
    if (legacySession?.getItem(dismissedKey) !== "true") return false;
    persistOnboardingDismissed(workspace, storage);
    legacySession.removeItem(dismissedKey);
    return true;
  } catch {
    return false;
  }
}
