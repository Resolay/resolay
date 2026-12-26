import {
  page,
  SavedView,
  type ViewCondition,
  ViewDisplay,
  ViewFilter,
} from "@resolay/schema";
import { type Display, displayViews } from "./display-options.ts";
import { filtersFromSearch, type TaskFilters } from "./task-filters.ts";

export function filtersOfView(
  conditions: readonly ViewCondition[],
): TaskFilters | null {
  const known = ViewFilter.safeParse(conditions);
  if (!known.success) return null;
  return filtersFromSearch(
    Object.fromEntries(
      known.data.map(({ field, operator, values }) => [
        field,
        `${operator === "isNot" ? "!" : ""}${values.join(",")}`,
      ]),
    ),
  );
}

const ViewPage = page(SavedView);

export const isKnownList = (at: unknown) => ViewPage.safeParse(at).success;

const KnownView = SavedView.extend({
  filter: ViewFilter,
  display: ViewDisplay.strict(),
});

export const isKnownView = (at: unknown) => KnownView.safeParse(at).success;

export const displayOf = ({ viewType, display }: SavedView) =>
  ({ ...displayViews[viewType].builtIn, ...display }) as Display;
