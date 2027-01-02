import { viewPreferencesOf } from "@resolay/schema";
import { DropdownMenu } from "radix-ui";
import { type ReactNode, type Ref, useState } from "react";
import {
  boardGrouping,
  type Display,
  type DisplayOrder,
  displayViews,
  emptyGroupsKey,
  layoutChange,
  type Ordering,
  shownLayout,
  teamLayouts,
} from "../display-options.ts";
import { buttonStyles } from "./button.tsx";
import {
  keepMenuOpen,
  Menu,
  MenuContent,
  MenuItem,
  MenuItemCheck,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  menuItem,
} from "./menu.tsx";
import type { TaskPresentation } from "./task-views.tsx";
import type { DisplayOptions } from "./use-display-options.ts";
import { useShellKeys } from "./use-task-keys.ts";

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
          onSelect={keepMenuOpen}
          className={menuItem}
        >
          <MenuItemCheck />
          {choice.label}
        </DropdownMenu.RadioItem>
      ))}
    </DropdownMenu.RadioGroup>
  );
}

export function CheckChoice({
  label,
  checked,
  onChange,
  ref,
}: {
  label: ReactNode;
  ref?: Ref<HTMLDivElement> | undefined;
  checked: boolean | "indeterminate";
  onChange: (checked: boolean) => void;
}) {
  return (
    <DropdownMenu.CheckboxItem
      ref={ref}
      checked={checked}
      onCheckedChange={onChange}
      onSelect={keepMenuOpen}
      className={menuItem}
    >
      <MenuItemCheck />
      {label}
    </DropdownMenu.CheckboxItem>
  );
}

const fields: readonly {
  key: keyof TaskPresentation["fields"];
  label: string;
}[] = [
  { key: "fieldPriority", label: "Priority" },
  { key: "fieldAssignee", label: "Assignee" },
  { key: "fieldLabels", label: "Labels" },
  { key: "fieldTimeInStatus", label: "Time in status" },
  { key: "fieldTimeWithHolder", label: "Time with holder" },
  { key: "fieldParent", label: "Parent" },
  { key: "fieldSubTasks", label: "Sub-tasks" },
];

const notOnTimeline = ["fieldLabels", "fieldTimeInStatus"];
const notAcrossTeams = [
  "fieldAssignee",
  "fieldLabels",
  "fieldTimeWithHolder",
  "fieldParent",
  "fieldSubTasks",
];

function FieldChoices({
  display,
  hidden,
  onChange,
  children,
}: {
  display: Display;
  hidden: readonly string[];
  onChange: (changes: Partial<Display>) => void;
  children?: ReactNode;
}) {
  return (
    <DropdownMenu.Group aria-label="Display properties" className="py-0.5">
      <MenuLabel>Display properties</MenuLabel>
      {fields.map(({ key, label }) =>
        hidden.includes(key) ? null : (
          <CheckChoice
            key={key}
            label={label}
            checked={display[key]}
            onChange={(shown) => onChange({ [key]: shown })}
          />
        ),
      )}
      {children}
    </DropdownMenu.Group>
  );
}

const timeInStatus = "timeInStatus";
const recentlyFinished = "recentlyFinished";
const manualGroupNote = "Manual order applies within each group.";

const directionLabel = (
  ordering: Ordering | typeof timeInStatus | typeof recentlyFinished,
  reversed: boolean | undefined,
) => {
  if (ordering === timeInStatus)
    return reversed ? "Longest first" : "Shortest first";
  if (ordering === "priority")
    return reversed ? "Highest priority first" : "Lowest priority first";
  return reversed ? "Newest first" : "Oldest first";
};

export function Segments<Value extends string | number>({
  label,
  value: chosen,
  choices,
  onChoose,
  padding = "px-2",
  children,
}: {
  label: string;
  value: Value;
  choices: readonly { value: Value; label: string }[];
  onChoose: (value: Value) => void;
  padding?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-2">
      {children}
      <fieldset
        aria-label={label}
        className="flex min-w-0 rounded-md border border-line bg-surface p-0.5"
      >
        {choices.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={chosen === value}
            onClick={() => onChoose(value)}
            className={`min-h-6.5 min-w-0 rounded text-[13px] font-medium text-ink-muted [overflow-wrap:anywhere] hover:bg-hover hover:text-ink aria-pressed:bg-tint aria-pressed:text-ink aria-pressed:underline aria-pressed:decoration-2 aria-pressed:underline-offset-4 ${padding}`}
          >
            {label}
          </button>
        ))}
      </fieldset>
    </div>
  );
}

export function LayoutSwitch({
  options: { display, change, saved },
}: {
  options: DisplayOptions;
}) {
  return (
    <Segments
      label="Layout"
      value={shownLayout(display)}
      choices={teamLayouts}
      padding="px-2 md:max-lg:px-1"
      onChoose={(chosen) => change(layoutChange(chosen, display))}
    >
      <p role="status" className="text-xs text-ink-muted empty:sr-only">
        {saved ? null : "Not saved"}
      </p>
    </Segments>
  );
}

export function DisplayTrigger() {
  return (
    <MenuTrigger
      aria-label="Display options"
      title="Display options"
      className={`${buttonStyles("secondary")} max-lg:w-7 max-lg:px-0`}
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
      <span className="max-lg:hidden">Display</span>
    </MenuTrigger>
  );
}

type OrderingProps = {
  display: DisplayOrder &
    Partial<Pick<Display, "orderManually" | "showCompletedTasks">>;
  onChange: (changes: Partial<Display>) => void;
};

function OrderingChoices({
  display,
  onChange,
  choices,
  manual = false,
}: OrderingProps & {
  choices: readonly { value: Ordering; label: string }[];
  manual?: boolean;
}) {
  const { viewOrdering } = display;
  const ordering = display.orderManually
    ? "manual"
    : display.orderByRecentlyFinished
      ? recentlyFinished
      : display.orderByTimeInStatus
        ? timeInStatus
        : viewOrdering;
  return (
    <>
      <ChoiceGroup
        label="Ordering"
        value={ordering}
        choices={[
          ...choices,
          ...(manual ? [{ value: "manual" as const, label: "Manual" }] : []),
          { value: timeInStatus, label: "Time in status" },
          { value: recentlyFinished, label: "Recently finished" },
        ]}
        onChoose={(chosen) =>
          onChange({
            viewOrdering:
              chosen === timeInStatus ||
              chosen === recentlyFinished ||
              chosen === "manual"
                ? viewOrdering
                : chosen,
            orderManually: chosen === "manual",
            ...(display.orderReversed && { orderReversed: false }),
            orderByTimeInStatus: chosen === timeInStatus,
            orderByRecentlyFinished: chosen === recentlyFinished,
            ...(chosen === recentlyFinished &&
              display.showCompletedTasks === "none" && {
                showCompletedTasks: "all",
              }),
          })
        }
      />
      {ordering !== "manual" && (
        <MenuItem
          onSelect={() => onChange({ orderReversed: !display.orderReversed })}
        >
          {directionLabel(ordering, display.orderReversed)}
        </MenuItem>
      )}
    </>
  );
}

export function OrderMenu({
  display,
  onChange,
}: OrderingProps & { display: Display }) {
  const [open, setOpen] = useState(false);
  useShellKeys((key, event) => {
    if (key !== "display") return;
    setOpen(true);
    event.preventDefault();
  });
  return (
    <Menu modal={false} open={open} onOpenChange={setOpen}>
      <DisplayTrigger />
      <MenuContent align="end" className="w-60">
        <OrderingChoices
          display={display}
          onChange={onChange}
          choices={displayViews.allTasks.choices.viewOrdering}
        />
        <ChoiceGroup
          label="Completed tasks"
          value={display.showCompletedTasks}
          choices={displayViews.myTasks.choices.showCompletedTasks ?? []}
          onChoose={(showCompletedTasks) => onChange({ showCompletedTasks })}
        />
        <FieldChoices
          display={display}
          hidden={notAcrossTeams}
          onChange={onChange}
        />
      </MenuContent>
    </Menu>
  );
}

export function DisplayMenu({ options }: { options: DisplayOptions }) {
  const { display, change } = options;
  const shape = viewPreferencesOf[options.view.viewType].shape;
  const choices = displayViews[options.view.viewType].choices;
  const layout = shownLayout(display);
  const [open, setOpen] = useState(false);
  useShellKeys((key, event) => {
    if (key === "display") setOpen(true);
    else if (key === "layout" && choices.layout !== null)
      change(layoutChange(layout === "board" ? "list" : "board", display));
    else return;
    event.preventDefault();
  });
  const onBoard = choices.layout !== null && layout === "board";
  const fallbackGrouping = choices.taskGrouping[0]?.value ?? "status";
  const emptyGroups = emptyGroupsKey[layout];
  const offersEmptyGroups =
    emptyGroups in shape && (onBoard || display.taskGrouping !== "none");
  const groupings = onBoard
    ? choices.taskGrouping.filter((choice) => choice.value !== "none")
    : choices.taskGrouping;
  return (
    <Menu modal={false} open={open} onOpenChange={setOpen}>
      <DisplayTrigger />
      <MenuContent
        align="end"
        className="w-60 sm:grid sm:w-120 sm:grid-cols-2 sm:gap-x-1 sm:[&_[role^=menuitem]]:h-7"
      >
        <div>
          {choices.layout === null ? null : (
            <ChoiceGroup
              label="Layout"
              value={layout}
              choices={"showTimeline" in shape ? teamLayouts : choices.layout}
              onChoose={(chosen) => change(layoutChange(chosen, display))}
            />
          )}
          <ChoiceGroup
            label="Grouping"
            value={
              onBoard
                ? boardGrouping(display.taskGrouping, fallbackGrouping)
                : display.taskGrouping
            }
            choices={groupings}
            onChoose={(grouping) => change({ taskGrouping: grouping })}
          />
          <OrderingChoices
            display={display}
            onChange={change}
            choices={choices.viewOrdering}
            manual={"orderManually" in shape}
          />
          {display.orderManually && (
            <p className="px-2 py-1 text-xs text-ink-muted">
              Moving a task changes the order for everyone on this team.
            </p>
          )}
          {display.orderManually &&
            layout === "list" &&
            display.taskGrouping !== "none" && (
              <>
                <p className="px-2 py-1 text-xs text-ink-muted">
                  {manualGroupNote}
                </p>
                <MenuItem
                  aria-description={manualGroupNote}
                  onSelect={() => change({ taskGrouping: "none" })}
                >
                  No grouping
                </MenuItem>
              </>
            )}
        </div>
        <div>
          {choices.showCompletedTasks === null ? null : (
            <ChoiceGroup
              label="Completed tasks"
              value={display.showCompletedTasks}
              choices={choices.showCompletedTasks}
              onChoose={(completed) =>
                change({ showCompletedTasks: completed })
              }
            />
          )}
          {offersEmptyGroups ? (
            <CheckChoice
              label="Show empty groups"
              checked={display[emptyGroups]}
              onChange={(shown) => change({ [emptyGroups]: shown })}
            />
          ) : null}
          <FieldChoices
            display={display}
            hidden={display.showTimeline ? notOnTimeline : []}
            onChange={change}
          >
            {"fieldLastHandoff" in shape && layout === "list" && (
              <CheckChoice
                label="Last hand-off"
                checked={display.fieldLastHandoff}
                onChange={(fieldLastHandoff) => change({ fieldLastHandoff })}
              />
            )}
          </FieldChoices>
          {options.resetToDefault && (
            <>
              <MenuSeparator />
              {options.saved ? null : (
                <p role="status" className="px-2 py-1.5 text-xs text-ink-muted">
                  Not saved. These options apply to this page only.
                </p>
              )}
              {options.setAsDefault && (
                <MenuItem onSelect={options.setAsDefault}>
                  Set as default
                </MenuItem>
              )}
              {options.saveAsNew && (
                <MenuItem onSelect={options.saveAsNew}>
                  Save as new view
                </MenuItem>
              )}
              {options.saveForEveryone && (
                <MenuItem onSelect={options.saveForEveryone}>
                  Save for everyone
                </MenuItem>
              )}
              <MenuItem
                disabled={!options.hasPersonal}
                onSelect={options.resetToDefault}
                className="data-disabled:text-ink-faint"
              >
                {options.setAsDefault
                  ? "Reset to default"
                  : "Reset to the view"}
              </MenuItem>
            </>
          )}
        </div>
      </MenuContent>
    </Menu>
  );
}
