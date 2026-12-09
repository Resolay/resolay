import { Link } from "@tanstack/react-router";

export function NotFound() {
  return (
    <div className="grid place-items-center px-6 py-24 text-center">
      <h1 className="text-base font-semibold">Not found</h1>
      <p className="mt-1 text-ink-muted">
        This page does not exist, or you cannot see it.
      </p>
      <Link to="/my-tasks/assigned" className="mt-4 font-medium underline">
        Go to My tasks
      </Link>
    </div>
  );
}
