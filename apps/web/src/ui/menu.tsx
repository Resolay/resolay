import { DropdownMenu } from "radix-ui";
import { type ComponentProps, type KeyboardEvent, useRef } from "react";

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

let typed = { menu: null as Element | null, text: "", at: 0 };

function entryNamed(text: string, items: HTMLElement[], at: number) {
  const name = (/^(.)\1+$/.test(text) ? text.slice(0, 1) : text).toLowerCase();
  const start = Math.max(name.length === 1 ? at + 1 : at, 0);
  return [...items.slice(start), ...items.slice(0, start)].find((item) =>
    item.textContent.trim().toLowerCase().startsWith(name),
  );
}

function moveAtOnce(event: KeyboardEvent) {
  const { key, timeStamp } = event;
  const from = event.target as HTMLElement;
  const menu = from.closest('[role="menu"]');
  if (!menu || event.ctrlKey || event.metaKey || event.altKey) return;
  const entries = '[role^="menuitem"]:not([data-disabled])';
  const items = [...menu.querySelectorAll<HTMLElement>(entries)];
  const at = items.indexOf(from);
  if (at < 0 && from !== menu) return;
  const typing = typed.menu === menu && timeStamp - typed.at < 1000;
  let to: HTMLElement | undefined;
  if (key.length === 1 && (key !== " " || typing)) {
    event.preventDefault();
    typed = { menu, text: (typing ? typed.text : "") + key, at: timeStamp };
    to = entryNamed(typed.text, items, at);
  } else if (at >= 0 && !event.shiftKey) {
    const [up, down] = [items[at - 1], items[at + 1]];
    const moves = { ArrowUp: up, ArrowDown: down, Home: items[0] };
    to = { ...moves, End: items.at(-1) }[key];
  }
  if (!to) return;
  event.preventDefault();
  to.focus();
}

const openButton = 'button[aria-haspopup="menu"][aria-expanded="true"]';
const focusMoved = () =>
  (document.activeElement as HTMLElement | null)?.tabIndex === 0;

export function MenuContent({
  className = "",
  onCloseAutoFocus,
  onInteractOutside,
  ...props
}: ComponentProps<typeof DropdownMenu.Content>) {
  const button = useRef<HTMLElement>(null);
  const giveBack = () =>
    focusMoved() || button.current?.focus({ preventScroll: true });
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        sideOffset={4}
        className={`${menuSurface} ${className}`}
        onKeyDownCapture={moveAtOnce}
        onInteractOutside={(event) => {
          button.current = document.querySelector<HTMLElement>(openButton);
          const signal = AbortSignal.timeout(1000);
          document.addEventListener("click", giveBack, { once: true, signal });
          onInteractOutside?.(event);
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          if (focusMoved()) event.preventDefault();
          else if (!event.defaultPrevented) giveBack();
        }}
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
