import { DropdownMenu } from "radix-ui";
import {
  type ComponentProps,
  createContext,
  type KeyboardEvent,
  type SyntheticEvent,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { preserveOverlayFocus, trackOverlayFocus } from "./overlay-focus.ts";
import { useOnline } from "./use-online.ts";

const WriteMenu = createContext(false);
export function Menu({
  write = false,
  open,
  onOpenChange,
  ...props
}: ComponentProps<typeof DropdownMenu.Root> & { write?: boolean }) {
  const online = useOnline();
  const [wasOpen, setWasOpen] = useState(false);
  const shown = !!open && (!write || online || wasOpen);
  if (write && shown !== wasOpen) setWasOpen(shown);
  useEffect(() => {
    if (open && !shown) onOpenChange?.(false);
  }, [open, shown, onOpenChange]);
  return (
    <WriteMenu value={write}>
      <DropdownMenu.Root
        {...props}
        {...(open === undefined ? {} : { open: shown })}
        onOpenChange={onOpenChange}
      />
    </WriteMenu>
  );
}

export function useWriteTrigger(write = true) {
  const online = useOnline();
  if (!write || online) return {};
  const block = (event: SyntheticEvent) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const reason = "You're offline";
  return {
    "aria-disabled": true as const,
    "aria-description": reason,
    title: reason,
    onClickCapture: block,
    onPointerDownCapture: (event: SyntheticEvent) => event.stopPropagation(),
    onKeyDownCapture: (event: KeyboardEvent) => {
      if (["Enter", " ", "ArrowDown"].includes(event.key)) block(event);
    },
  };
}

export function MenuTrigger(
  props: ComponentProps<typeof DropdownMenu.Trigger>,
) {
  const offline = useWriteTrigger(useContext(WriteMenu));
  return (
    <DropdownMenu.Trigger
      {...props}
      {...offline}
      disabled={!offline["aria-disabled"] && props.disabled}
    />
  );
}

const lastMenuFocus = new WeakMap<HTMLElement, HTMLElement>();

export function focusMenuStart(item: HTMLElement | null) {
  const menu = item?.closest<HTMLElement>('[role="menu"]');
  if (
    !item ||
    !menu ||
    (lastMenuFocus.has(menu) && lastMenuFocus.get(menu) !== item)
  )
    return;
  const focus = () => item.focus({ preventScroll: true });
  focus();
  if (document.activeElement !== item)
    menu.addEventListener(
      "focusin",
      (event) => {
        if (!menu.contains(item)) return;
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

export function focusMenuCurrent(item: HTMLElement | null) {
  if (item && document.activeElement === item.closest('[role="menu"]'))
    return focusMenuStart(item);
  return undefined;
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

const menuEntries = '[role^="menuitem"]:not([data-disabled])';

export function pageOption(list: Element | null, at: number, key: string) {
  if (!list || list.scrollHeight <= list.clientHeight) return;
  const items = [...list.querySelectorAll(`${menuEntries}, [role="option"]`)];
  if (!items[at]) return;
  const top = (item: Element) => item.getBoundingClientRect().top;
  const step = key === "PageDown" ? 1 : -1;
  const limit = top(items[at]) + step * list.clientHeight;
  const next =
    step > 0
      ? items.findLastIndex((item) => top(item) <= limit)
      : items.findIndex((item) => top(item) >= limit);
  return next === at && items[at + step] ? at + step : next;
}

function moveAtOnce(event: KeyboardEvent) {
  const { key, timeStamp } = event;
  const from = event.target as HTMLElement;
  const menu = from.closest('[role="menu"]');
  if (!menu || event.ctrlKey || event.metaKey || event.altKey) return;
  if (from === menu && ["Enter", " "].includes(key))
    return event.preventDefault();
  const items = [...menu.querySelectorAll<HTMLElement>(menuEntries)];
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
    if (/^Page(Up|Down)$/.test(key))
      to = items[pageOption(menu, at, key) ?? -1];
  }
  if (!to) return;
  event.preventDefault();
  to.focus();
}

export function MenuContent({
  className = "",
  onCloseAutoFocus,
  ...props
}: ComponentProps<typeof DropdownMenu.Content>) {
  const observer = useRef<MutationObserver>(null);
  const contentRef = useCallback((element: HTMLDivElement | null) => {
    const untrack = trackOverlayFocus(element);
    return () => {
      observer.current?.disconnect();
      untrack?.();
    };
  }, []);
  return (
    <DropdownMenu.Portal>
      <DropdownMenu.Content
        ref={contentRef}
        sideOffset={4}
        className={`${menuSurface} ${className}`}
        onKeyDownCapture={moveAtOnce}
        onFocusCapture={(event) => {
          const item = event.target;
          if (!(item instanceof HTMLElement)) return;
          const menu = item.closest<HTMLElement>('[role="menu"]');
          if (!menu) return;
          if (item === menu) {
            const last = lastMenuFocus.get(menu);
            if (event.relatedTarget || !last) return;
            event.stopPropagation();
            if (menu.contains(last)) last.focus({ preventScroll: true });
            return;
          }
          lastMenuFocus.set(menu, item);
          observer.current?.disconnect();
          observer.current = new MutationObserver(() => {
            if (menu.isConnected && document.activeElement === document.body)
              (menu.contains(item) ? item : menu).focus({
                preventScroll: true,
              });
          });
          observer.current.observe(menu, { childList: true, subtree: true });
        }}
        onCloseAutoFocus={(event) => {
          const lost = () => document.activeElement === document.body;
          if (!lost()) event.preventDefault();
          preserveOverlayFocus(event);
          onCloseAutoFocus?.(event);
          if (event.defaultPrevented || !lost()) return;
          const id = (event.target as Element).getAttribute("aria-labelledby");
          document.getElementById(id ?? "")?.focus({ preventScroll: true });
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
