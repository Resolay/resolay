import { Dialog as RadixDialog } from "radix-ui";
import type { ComponentProps, MouseEvent, ReactNode } from "react";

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
    "top-[10vh] flex max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] flex-col gap-3 overflow-hidden p-4",
  command:
    "top-[12vh] flex max-h-[70vh] w-[min(40rem,calc(100vw-2rem))] flex-col overflow-hidden",
};

export function DialogContent({
  title,
  description,
  children,
  placement = "form",
  titleHidden = false,
  titleStart,
  ...events
}: ContentEvents & {
  title: string;
  description?: string;
  children: ReactNode;
  placement?: keyof typeof placements;
  titleHidden?: boolean;
  titleStart?: ReactNode;
}) {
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
        className={`fixed left-1/2 z-50 -translate-x-1/2 rounded-xl border border-line bg-surface shadow-xl ${placements[placement]}`}
        {...(description === undefined
          ? { "aria-describedby": undefined }
          : {})}
        {...events}
      >
        {titleStart === undefined ? (
          heading
        ) : (
          <div className="flex min-w-0 items-center gap-2">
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
  onCloseAutoFocus,
}: {
  title: string;
  children: ReactNode;
  onClick: (event: MouseEvent<HTMLDivElement>) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
      <RadixDialog.Content
        aria-describedby={undefined}
        className="fixed inset-y-0 left-0 z-50 flex w-[min(var(--spacing-rail),85vw)] flex-col border-line border-r bg-canvas shadow-xl"
        onClick={onClick}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}
