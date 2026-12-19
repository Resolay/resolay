import { DropdownMenu } from "radix-ui";
import { boardGrouping, displayViews } from "../display-options.ts";
import { buttonStyles } from "./button.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  menuItem,
} from "./menu.tsx";
import type { DisplayOptions } from "./use-display-options.ts";

function Check() {
  return (
    <span className="grid size-4 shrink-0 place-items-center">
      <DropdownMenu.ItemIndicator>
        <svg viewBox="0 0 16 16" aria-hidden className="size-3.5">
          <path
            d="m3.5 8.5 3 3 6-7"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </DropdownMenu.ItemIndicator>
    </span>
  );
}

function keepOpen(event: Event) {
  event.preventDefault();
}

function ChoiceGroup<Value extends string>({
  label,
  value,
  choices,
  onChoose,
}: {
  label: string;
  value: Value;
  choices: readonly { value: Value; label: string }[];
  onChoose: (value: Value) => void;
}) {
  return (
    <DropdownMenu.RadioGroup
      aria-label={label}
      value={value}
      onValueChange={(chosen) => {
        const choice = choices.find((each) => each.value === chosen);
        if (choice !== undefined) onChoose(choice.value);
      }}
      className="py-0.5"
    >
      <MenuLabel>{label}</MenuLabel>
      {choices.map((choice) => (
        <DropdownMenu.RadioItem
          key={choice.value}
          value={choice.value}
          onSelect={keepOpen}
          className={menuItem}
        >
          <Check />
          {choice.label}
        </DropdownMenu.RadioItem>
      ))}
    </DropdownMenu.RadioGroup>
  );
}

const fields: readonly {
  key: "fieldPriority" | "fieldAssignee";
  label: string;
}[] = [
  { key: "fieldPriority", label: "Priority" },
  { key: "fieldAssignee", label: "Assignee" },
];

export function DisplayMenu({ options }: { options: DisplayOptions }) {
  const { display, change } = options;
  const { choices } = displayViews[options.view.viewType];
  const onBoard = choices.layout !== null && display.layout === "board";
  const groupings = onBoard
    ? choices.taskGrouping.filter((choice) => choice.value !== "none")
    : choices.taskGrouping;
  return (
    <Menu modal={false}>
      <MenuTrigger
        aria-label="Display options"
        className={buttonStyles("secondary")}
      >
        <svg viewBox="0 0 16 16" aria-hidden className="size-3.5">
          <path
            d="M2.5 4.5h11M4.5 8h7M6.5 11.5h3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
        Display
      </MenuTrigger>
      <MenuContent
        align="end"
        className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-60 overflow-y-auto"
      >
        {choices.layout === null ? null : (
          <ChoiceGroup
            label="Layout"
            value={display.layout}
            choices={choices.layout}
            onChoose={(layout) => change("layout", layout)}
          />
        )}
        <ChoiceGroup
          label="Grouping"
          value={
            onBoard ? boardGrouping(display.taskGrouping) : display.taskGrouping
          }
          choices={groupings}
          onChoose={(grouping) => change("taskGrouping", grouping)}
        />
        <ChoiceGroup
          label="Ordering"
          value={display.viewOrdering}
          choices={choices.viewOrdering}
          onChoose={(ordering) => change("viewOrdering", ordering)}
        />
        {choices.showCompletedTasks === null ? null : (
          <ChoiceGroup
            label="Completed tasks"
            value={display.showCompletedTasks}
            choices={choices.showCompletedTasks}
            onChoose={(completed) => change("showCompletedTasks", completed)}
          />
        )}
        <DropdownMenu.Group aria-label="Display properties" className="py-0.5">
          <MenuLabel>Display properties</MenuLabel>
          {fields.map(({ key, label }) => (
            <DropdownMenu.CheckboxItem
              key={key}
              checked={display[key]}
              onCheckedChange={(shown) => change(key, shown)}
              onSelect={keepOpen}
              className={menuItem}
            >
              <Check />
              {label}
            </DropdownMenu.CheckboxItem>
          ))}
        </DropdownMenu.Group>
        <MenuSeparator />
        {options.saved ? null : (
          <p role="status" className="px-2 py-1.5 text-xs text-ink-muted">
            Not saved. These options apply to this page only.
          </p>
        )}
        <MenuItem onSelect={options.setAsDefault}>Set as default</MenuItem>
        <MenuItem
          disabled={!options.hasPersonal}
          onSelect={options.resetToDefault}
          className="data-disabled:text-ink-faint"
        >
          Reset to default
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}
