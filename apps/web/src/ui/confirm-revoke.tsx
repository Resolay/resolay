import type { ReactNode } from "react";
import { Button } from "./button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTrigger,
} from "./dialog.tsx";
import { ErrorAlert } from "./form-alert.tsx";

export function ConfirmRevoke({
  confirming,
  setConfirming,
  revoke,
  onRevoke,
  action,
  actionLabel,
  title,
  description,
  variant = "ghost",
  children,
}: {
  confirming: boolean;
  setConfirming: (confirming: boolean) => void;
  revoke: { error: Error | null; isPending: boolean; reset: () => void };
  onRevoke: () => void;
  action: string;
  actionLabel?: string;
  title: string;
  description: string;
  variant?: "ghost" | "secondary";
  children?: ReactNode;
}) {
  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        setConfirming(open);
        if (!open) revoke.reset();
      }}
    >
      <DialogTrigger asChild>
        <Button variant={variant} aria-label={actionLabel}>
          {action}
        </Button>
      </DialogTrigger>
      {confirming ? (
        <DialogContent title={title} description={description}>
          <div className="grid gap-4">
            {children}
            <ErrorAlert error={revoke.error} />
            <div className="flex justify-end gap-2">
              <DialogClose asChild>
                <Button variant="ghost">Cancel</Button>
              </DialogClose>
              <Button
                variant="primary"
                disabled={revoke.isPending}
                onClick={onRevoke}
              >
                {action}
              </Button>
            </div>
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
