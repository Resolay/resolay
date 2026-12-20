import type { ReactNode } from "react";
import { CopyButton } from "./copy-button.tsx";

export function ShownOnce({
  label,
  value,
  children,
}: {
  label: "Signing secret" | "Invite link" | "Client secret";
  value: string;
  children?: ReactNode;
}) {
  const noun = label.toLowerCase();
  return (
    <div
      role="status"
      aria-label={label}
      className="grid gap-2 rounded-md border border-line bg-hover/60 p-3 text-[13px]"
    >
      <p>Copy the {noun} now. You will not see it again.</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 break-all font-mono text-xs">
          {value}
        </code>
        <CopyButton label={`Copy ${noun}`} value={value} />
      </div>
      {children}
    </div>
  );
}
