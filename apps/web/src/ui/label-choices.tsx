import type { Label, LabelId } from "@resolay/schema";
import { CheckChoice } from "./display-menu.tsx";
import { MenuItem } from "./menu.tsx";

export function toggledLabel(
  ids: readonly LabelId[],
  label: Label,
  labels: readonly Label[],
) {
  if (ids.includes(label.id)) return ids.filter((id) => id !== label.id);
  return [
    ...labels
      .filter(
        (each) =>
          ids.includes(each.id) &&
          (label.groupId === null || each.groupId !== label.groupId),
      )
      .map(({ id }) => id),
    label.id,
  ];
}

export function LabelChoices({
  labels,
  selected,
  onToggle,
}: {
  labels: readonly Label[];
  selected: readonly LabelId[];
  onToggle: (label: Label) => void;
}) {
  return labels.length === 0 ? (
    <MenuItem disabled>No labels in this team</MenuItem>
  ) : (
    labels.map((label) => (
      <CheckChoice
        key={label.id}
        checked={selected.includes(label.id)}
        onChange={() => onToggle(label)}
        label={
          <>
            <span
              aria-hidden
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: label.color }}
            />
            {label.name}
          </>
        }
      />
    ))
  );
}
