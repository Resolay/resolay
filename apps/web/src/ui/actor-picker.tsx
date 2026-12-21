import type { ActorId } from "@resolay/schema";
import { MenuItem } from "./menu.tsx";

export function ActorChoices({
  actors,
  emptyLabel,
  onChoose,
  showHandles = false,
}: {
  actors: readonly { id: ActorId; displayName: string; handle: string }[];
  emptyLabel: string;
  onChoose: (id: ActorId | null) => void;
  showHandles?: boolean;
}) {
  return (
    <>
      <MenuItem onSelect={() => onChoose(null)}>{emptyLabel}</MenuItem>
      {actors.map(({ id, displayName, handle }) => (
        <MenuItem key={id} onSelect={() => onChoose(id)}>
          <span className="truncate" title={displayName}>
            {displayName}
          </span>
          {showHandles && (
            <span
              className="ml-auto max-w-1/2 truncate text-ink-muted text-xs"
              title={`@${handle}`}
            >
              @{handle}
            </span>
          )}
        </MenuItem>
      ))}
    </>
  );
}
