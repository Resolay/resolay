import { lazyRouteComponent } from "@tanstack/react-router";
import type { ReactNode } from "react";

type SettingsScreens = typeof import("./screens/settings.ts");
export class SettingsChunkError extends Error {
  readonly offline =
    !navigator.onLine &&
    this.cause instanceof TypeError &&
    /dynamically imported module|Importing a module script failed/.test(
      this.cause.message,
    );
}

export function settings() {
  return import("./screens/settings.ts").catch((cause) => {
    throw new SettingsChunkError("The settings page could not load.", {
      cause,
    });
  });
}

export function settingsScreen(
  component: (screens: SettingsScreens) => () => ReactNode,
) {
  return lazyRouteComponent(async () => ({
    default: component(await settings()),
  }));
}
