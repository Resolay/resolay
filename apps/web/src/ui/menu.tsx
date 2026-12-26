import { DropdownMenu } from "radix-ui";
import type { ComponentProps, KeyboardEvent } from "react";

export const Menu = DropdownMenu.Root;
export const MenuTrigger = DropdownMenu.Trigger;

export function focusMenuStart(item: HTMLElement | null) {
  const menu = item?.closest<HTMLElement>('[role="menu"]');
  if (!item || !menu) return;
  const focus = () => item.focus({ preventScroll: true });
  focus();
  if (document.activeElement !== item)
    menu.addEventListener(
      "focusin",
      (event) => {
        event.stopPropagation();
        focus();
      },
      { once: true },
    );
  const observer = new ResizeObserver(() => {
    if (document.activeElement === item)
      menu.scrollTop =
        item.offsetTop - (menu.clientHeight - item.offsetHeight) / 2;
  });
  observer.observe(menu);
  return () => observer.disconnect();
}

export const menuSurface =
  "z-50 max-h-(--radix-dropdown-menu-content-available-height) max-w-[calc(100vw-1rem)] min-w-48 overflow-x-hidden overflow-y-auto rounded-lg border border-line bg-surface p-1 text-[13px] shadow-lg";

function moveAtOnce(event: KeyboardEvent) {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const from = event.target as HTMLElement;
  const entries = from
    .closest('[role="menu"]')
    ?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([data-disabled])');
  const items = [...(entries ?? [])];
  const at = items.indexOf(from);
  if (at < 0) return;
  const to = {
    ArrowUp: items[at - 1],
    ArrowDown: items[at + 1],
    Home: items[0],
    End: items.at(-1),
  }[event.key];
  if (!to) return;
  event.preventDefault();
  to.focus();
}

export function MenuContent({
  className = "",
  ...props
}: ComponentProps<typeof DropdownMenu.Content>) {
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        sideOffset={4}
        className={`${menuSurface} ${className}`}
        onKeyDownCapture={moveAtOnce}
        {...props}
      />
    </DropdownMenu.Portal>
  );
}

export const menuItem =
  "flex h-8 cursor-default select-none items-center gap-2 overflow-hidden rounded-md px-2 text-ink focus-visible:-outline-offset-2 data-highlighted:bg-hover";

export function MenuItem({
  className = "",
  current = false,
  ...props
}: ComponentProps<typeof DropdownMenu.Item> & { current?: boolean }) {
  return (
    <DropdownMenu.Item
      aria-current={current || undefined}
      className={`${menuItem} aria-[current]:after:ml-auto aria-[current]:after:pl-2 aria-[current]:after:content-['✓'/''] ${className}`}
      {...props}
    />
  );
}

export function MenuCheckboxItem({
  className = "",
  children,
  ...props
}: ComponentProps<typeof DropdownMenu.CheckboxItem>) {
  return (
    <DropdownMenu.CheckboxItem
      onSelect={keepMenuOpen}
      className={`${menuItem} ${className}`}
      {...props}
    >
      <MenuItemCheck />
      {children}
    </DropdownMenu.CheckboxItem>
  );
}

export function MenuItemCheck() {
  return (
    <span className="grid size-4 shrink-0 place-items-center">
      <DropdownMenu.ItemIndicator className="group">
        <svg
          viewBox="0 0 16 16"
          aria-hidden
          className="size-3.5 fill-none stroke-current stroke-[1.75]"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path
            d="m3.5 8.5 3 3 6-7"
            className="group-data-[state=indeterminate]:hidden"
          />
          <path
            d="M4 8h8"
            className="hidden group-data-[state=indeterminate]:inline"
          />
        </svg>
      </DropdownMenu.ItemIndicator>
    </span>
  );
}

export function keepMenuOpen(event: Event) {
  event.preventDefault();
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
