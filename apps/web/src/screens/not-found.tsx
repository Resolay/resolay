import { Link, useLocation } from "@tanstack/react-router";
import { buttonStyles } from "../ui/button.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { UnsentTexts } from "../ui/unsent-texts.tsx";
import { useUnsent } from "../unsent.ts";

export function NotFound({
  standalone = false,
}: {
  standalone?: boolean;
} = {}) {
  const path = useLocation({ select: ({ pathname }) => pathname });
  const texts = useUnsent().filter(
    ({ state, identifier }) => state && path === `/tasks/${identifier}`,
  );
  if (!standalone)
    return (
      <div className="mx-auto max-w-5xl px-6">
        <EmptyState
          title="Not found"
          heading
          action={
            <Link to="/my-tasks/assigned" className={buttonStyles("primary")}>
              Go to My tasks
            </Link>
          }
        >
          This page does not exist, or you cannot see it.
        </EmptyState>
        <UnsentTexts texts={texts} />
      </div>
    );
  return (
    <div className="grid place-items-center px-6 py-24 text-center">
      <h1 className="text-base font-semibold">Not found</h1>
      <p className="mt-1 text-ink-muted">
        This page does not exist, or you cannot see it.
      </p>
      <Link to="/my-tasks/assigned" className="mt-4 font-medium underline">
        Go to My tasks
      </Link>
      <UnsentTexts texts={texts} />
    </div>
  );
}
