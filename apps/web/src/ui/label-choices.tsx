import type { Label, LabelId } from "@resolay/schema";
import { useState } from "react";
import { CheckChoice } from "./display-menu.tsx";
import { focusMenuStart, MenuItem } from "./menu.tsx";

export function toggledLabel(
  ids: readonly LabelId[],
  label: Label,
  labels: readonly Label[],
) {
  if (ids.includes(label.id)) return ids.filter((id) => id !== label.id);
  const same = labels.filter((l) => l.groupId && l.groupId === label.groupId);
  return [
    ...ids.filter((id) => !same.some((each) => each.id === id)),
    label.id,
  ];
}

export function LabelChoices({
  labels,
  selected,
  mixed = [],
  onToggle,
}: {
  labels: readonly Label[];
  selected: readonly LabelId[];
  mixed?: readonly LabelId[];
  onToggle: (label: Label) => void;
}) {
  const [start] = useState(() =>
    labels.find(({ id }) => selected.includes(id)),
  );
  return labels.length === 0 ? (
    <MenuItem disabled>No labels in this team</MenuItem>
  ) : (
    labels.map((label) => (
      <CheckChoice
        key={label.id}
        ref={label.id === start?.id ? focusMenuStart : undefined}
        checked={
          mixed.includes(label.id)
            ? "indeterminate"
            : selected.includes(label.id)
        }
        onChange={() => onToggle(label)}
        label={
          <>
            <span
              aria-hidden
              className="size-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: label.color }}
            />
            <span className="truncate" title={label.name}>
              {label.name}
            </span>
          </>
        }
      />
    ))
  );
}
