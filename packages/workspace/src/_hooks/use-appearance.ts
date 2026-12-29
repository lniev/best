import { useState, useSyncExternalStore } from "react";

export type Appearance = "light" | "dark" | "system";

const systemTheme = "(prefers-color-scheme: light)";

function subscribe(listener: () => void) {
  const media = window.matchMedia?.(systemTheme);
  media?.addEventListener("change", listener);
  return () => media?.removeEventListener("change", listener);
}

function systemLight() {
  return window.matchMedia?.(systemTheme).matches ?? false;
}

function storedTheme(key: string): Appearance {
  try {
    const value = window.localStorage.getItem(key);
    if (value === "system" || value === "light") return value;
  } catch {
    // A private window can deny storage. The current visit still works.
  }
  return "dark";
}

// Workspace is mounted per signed-in account. Keep the existing dark default
// and share one state between the navigation shortcut and Settings.
export function useAppearance(userId: number) {
  const key = "best.appearance." + userId;
  const [appearance, select] = useState<Appearance>(() => storedTheme(key));
  const daylight = useSyncExternalStore(subscribe, systemLight, () => false);
  const light = appearance === "system" ? daylight : appearance === "light";

  function setAppearance(next: Appearance) {
    select(next);
    try {
      window.localStorage.setItem(key, next);
    } catch {
      // Local storage is optional.
    }
  }

  return {
    appearance,
    setAppearance,
    light,
    toggleTheme: () => setAppearance(light ? "dark" : "light"),
  };
}
