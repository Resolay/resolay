import { DropdownMenu } from "radix-ui";
import type { ComponentProps } from "react";

export const Menu = DropdownMenu.Root;
export const MenuTrigger = DropdownMenu.Trigger;

export function MenuContent({
  className = "",
  ...props
}: ComponentProps<typeof DropdownMenu.Content>) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        sideOffset={4}
        className={`z-50 min-w-48 rounded-lg border border-line bg-surface p-1 text-[13px] shadow-lg ${className}`}
        {...props}
      />
    </DropdownMenu.Portal>
  );
}

export const menuItem =
  "flex h-8 cursor-default select-none items-center gap-2 rounded-md px-2 text-ink focus-visible:-outline-offset-2 data-highlighted:bg-hover";

export function MenuItem({
  className = "",
  ...props
}: ComponentProps<typeof DropdownMenu.Item>) {
  return (
    <DropdownMenu.Item className={`${menuItem} ${className}`} {...props} />
  );
}

export function MenuLabel(props: ComponentProps<typeof DropdownMenu.Label>) {
  return (
    <DropdownMenu.Label
      className="truncate px-2 py-1.5 text-xs text-ink-muted"
      {...props}
    />
  );
}

export function MenuSeparator() {
  return <DropdownMenu.Separator className="my-1 h-px bg-line" />;
}
