import { Dialog as RadixDialog } from "radix-ui";
import type { ReactNode } from "react";

export const Dialog = RadixDialog.Root;
export const DialogTrigger = RadixDialog.Trigger;
export const DialogClose = RadixDialog.Close;

export function DialogContent({
  title,
  description,
  children,
  onCloseAutoFocus,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className="fixed inset-0 z-40 bg-black/30" />
      <RadixDialog.Content
        className="fixed top-[15vh] left-1/2 z-50 grid w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 gap-4 rounded-xl border border-line bg-surface p-5 shadow-xl"
        {...(description === undefined
          ? { "aria-describedby": undefined }
          : {})}
        {...(onCloseAutoFocus === undefined ? {} : { onCloseAutoFocus })}
      >
        <RadixDialog.Title className="text-base font-semibold">
          {title}
        </RadixDialog.Title>
        {description === undefined ? null : (
          <RadixDialog.Description className="-mt-2 text-ink-muted">
            {description}
          </RadixDialog.Description>
        )}
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  );
}
