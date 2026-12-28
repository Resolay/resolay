import { lazyRouteComponent } from "@tanstack/react-router";
import type { ReactNode } from "react";

type SettingsScreens = typeof import("./screens/settings.ts");
export class SettingsChunkError extends Error {}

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
