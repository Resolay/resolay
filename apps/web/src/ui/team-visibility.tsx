import { TeamVisibility } from "@resolay/schema";
import { useId } from "react";

export const visibilities: Record<
  TeamVisibility,
  { label: string; hint: string }
> = {
  public: {
    label: "Public",
    hint: "Everyone in the workspace can open this team and work in it.",
  },
  private: {
    label: "Private",
    hint: "Only its members and workspace owners can open this team. Workspace admins can see its name and join it.",
  },
};

export function VisibilityChoices({
  value,
  onChange,
  disabled,
}: {
  value: TeamVisibility;
  onChange: (value: TeamVisibility) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <fieldset className="grid gap-2" disabled={disabled}>
      <legend className="mb-1.5 text-[13px] font-medium">Access</legend>
      {TeamVisibility.options.map((option) => (
        <div key={option} className="grid gap-0.5">
          <label className="flex min-h-6 items-center gap-2 text-[13px]">
            <input
              type="radio"
              name="visibility"
              value={option}
              checked={value === option}
              onChange={() => onChange(option)}
              aria-describedby={`${id}-${option}`}
              className="m-0 size-6 shrink-0"
            />
            {visibilities[option].label}
          </label>
          <p id={`${id}-${option}`} className="pl-8 text-xs text-ink-muted">
            {visibilities[option].hint}
          </p>
        </div>
      ))}
    </fieldset>
  );
}
