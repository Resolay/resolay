import { Dialog as RadixDialog } from "radix-ui";
import {
  type ComponentProps,
  type MouseEvent,
  type ReactNode,
  useRef,
  useSyncExternalStore,
} from "react";
import { preserveOverlayFocus, trackOverlayFocus } from "./overlay-focus.ts";

export const Dialog = RadixDialog.Root;
export const DialogTrigger = RadixDialog.Trigger;
export const DialogClose = RadixDialog.Close;

type ContentEvents = Pick<
  ComponentProps<typeof RadixDialog.Content>,
  | "onOpenAutoFocus"
  | "onCloseAutoFocus"
  | "onEscapeKeyDown"
  | "onInteractOutside"
  | "onKeyDownCapture"
>;

const placements = {
  form: "top-[15vh] grid max-h-[80vh] w-[min(32rem,calc(100vw-2rem))] gap-4 overflow-y-auto p-5",
  compose:
    "top-[10vh] flex max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] flex-col gap-3 overflow-hidden p-4 data-low:scroll-py-2 data-low:overflow-y-auto data-low:*:shrink-0",
  command:
    "top-[12vh] flex max-h-[70vh] w-[min(40rem,calc(100vw-2rem))] flex-col overflow-hidden",
};

const ratios = { form: [15, 80], compose: [10, 85], command: [12, 70] };

function onViewport(fn: () => void) {
  const c = new AbortController();
  for (const t of [window, window.visualViewport])
    t?.addEventListener("resize", fn, { signal: c.signal });
  window.visualViewport?.addEventListener("scroll", fn, { signal: c.signal });
  return () => c.abort();
}

function placementOf(placement: keyof typeof placements): string {
  const v = window.visualViewport;
  const s =
    !!v && v.scale <= 1.01 && (v.offsetTop !== 0 || v.height < innerHeight - 1);
  const [t, h] = s ? [v.offsetTop, v.height] : [0, innerHeight];
  const [topPct = 15, maxPct = 80] = ratios[placement];
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const low = h / rem < (rem > 16 ? 26 : 22) && placement === "compose";
  const tight =
    placement !== "command" &&
    (h < 360 || (h < 480 && (innerWidth < 480 || s)));
  const style = tight
    ? { top: t + 8, maxHeight: Math.max(0, h - 16) }
    : s
      ? { top: t + (h * topPct) / 100, maxHeight: (h * maxPct) / 100 }
      : undefined;
  return JSON.stringify({ low, style });
}

export function DialogContent({
  title,
  description,
  children,
  placement = "form",
  titleHidden = false,
  titleStart,
  onCloseAutoFocus,
  ...events
}: ContentEvents & {
  title: string;
  description?: string;
  children: ReactNode;
  placement?: keyof typeof placements;
  titleHidden?: boolean;
  titleStart?: ReactNode;
}) {
  const placed = useRef("");
  const { low, style } = JSON.parse(
    useSyncExternalStore(onViewport, () => {
      if (!placed.current || (window.visualViewport?.scale ?? 1) <= 1.01)
        placed.current = placementOf(placement);
      return placed.current;
    }),
  ) as { low: boolean; style?: { top: number; maxHeight: number } };
  const heading = (
    <RadixDialog.Title
      className={
        titleHidden ? "sr-only" : "wrap-anywhere text-base font-semibold"
      }
    >
      {title}
    </RadixDialog.Title>
  );
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
      <RadixDialog.Content
        ref={trackOverlayFocus}
        onCloseAutoFocus={(event) => {
          preserveOverlayFocus(event);
          onCloseAutoFocus?.(event);
        }}
        data-low={low || undefined}
        style={style}
        className={`fixed left-1/2 z-50 -translate-x-1/2 rounded-xl border border-line bg-surface shadow-xl ${placements[placement]}`}
        {...(description === undefined
          ? { "aria-describedby": undefined }
          : {})}
        {...events}
      >
        {titleStart === undefined ? (
          heading
        ) : (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {titleStart}
            {heading}
          </div>
        )}
        {description === undefined ? null : (
          <RadixDialog.Description className="-mt-2 wrap-anywhere text-ink-muted">
            {description}
          </RadixDialog.Description>
        )}
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}

export function DrawerContent({
  title,
  children,
  onClick,
  onOpenAutoFocus,
  onCloseAutoFocus,
}: {
  title: string;
  children: ReactNode;
  onClick: (event: MouseEvent<HTMLDivElement>) => void;
  onOpenAutoFocus: (event: Event) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
      <RadixDialog.Content
        ref={trackOverlayFocus}
        aria-describedby={undefined}
        className="fixed inset-y-0 left-0 z-50 flex w-[min(var(--spacing-rail),85vw)] flex-col border-line border-r bg-canvas shadow-xl"
        onClick={onClick}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={(event) => {
          preserveOverlayFocus(event);
          onCloseAutoFocus(event);
        }}
      >
        <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}
