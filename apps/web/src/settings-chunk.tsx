import { lazyRouteComponent } from "@tanstack/react-router";
import type { ReactNode } from "react";

type SettingsScreens = typeof import("./screens/settings.ts");
export class SettingsChunkMissing extends Error {}

let attempt = 0;
let screens: Promise<SettingsScreens> | undefined;

export function settingsScreens(): Promise<SettingsScreens> {
  if (!import.meta.env.PROD) return import("./screens/settings.ts");
  if (!screens) {
    const url = new URL("__RESOLAY_SETTINGS_CHUNK__", location.origin);
    if (attempt > 0) url.searchParams.set("retry", String(attempt));
    const pending: Promise<SettingsScreens> = attempt
      ? import(url.href)
      : import("./screens/settings.ts");
    screens = pending.catch(async () => {
      const response = await fetch(url, {
        method: "HEAD",
        cache: "no-store",
      }).catch(() => undefined);
      attempt += 1;
      screens = undefined;
      if (response?.status === 404)
        throw new SettingsChunkMissing("Reload to open this page.");
      throw new Error("The settings page could not load.");
    });
  }
  return screens;
}

export function settingsScreen(
  component: (screens: SettingsScreens) => () => ReactNode,
) {
  return lazyRouteComponent(async () => ({
    default: component(await settingsScreens()),
  }));
}
