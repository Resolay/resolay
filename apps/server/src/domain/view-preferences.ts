import {
  type ViewPreferencesValues,
  type ViewType,
  viewPreferencesOf,
} from "@resolay/schema";
import type { z } from "zod";

export function acceptedPreferences(
  viewType: ViewType,
  stored: unknown,
): ViewPreferencesValues {
  if (typeof stored !== "object" || stored === null) return {};
  const accepted = viewPreferencesOf[viewType];
  const acceptedValue: Record<string, z.ZodType> = accepted.shape;
  return accepted.parse(
    Object.fromEntries(
      Object.entries(stored).filter(
        ([key, value]) =>
          Object.hasOwn(acceptedValue, key) &&
          acceptedValue[key]?.safeParse(value).success,
      ),
    ),
  );
}
