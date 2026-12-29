import { useQueryClient } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { type ComponentProps, useEffect, useRef } from "react";
import { taskBatches } from "../task-writes.ts";

export function TaskRowLink({
  identifier,
  ...props
}: Omit<ComponentProps<"a">, "href" | "target"> & { identifier: string }) {
  const router = useRouter();
  const client = useQueryClient();
  const timer = useRef<number>(undefined);
  const clear = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const blocked = (link: HTMLAnchorElement) =>
    taskBatches.has(client) || link.closest("[data-selecting]") !== null;
  const destination = {
    to: "/tasks/$identifier",
    params: { identifier },
  } as const;
  return (
    <Link
      {...props}
      {...destination}
      onMouseEnter={(event) => event.preventDefault()}
      onFocus={(event) => {
        if (taskBatches.has(client)) event.preventDefault();
      }}
      onPointerMove={(event) => {
        const link = event.currentTarget;
        if (
          timer.current !== undefined ||
          blocked(link) ||
          event.pointerType === "touch" ||
          (!event.movementX && !event.movementY) ||
          router.options.defaultPreload !== "intent"
        )
          return;
        timer.current = window.setTimeout(() => {
          if (!link.isConnected || blocked(link)) clear();
          else void router.preloadRoute(destination).catch(() => {});
        }, router.options.defaultPreloadDelay);
      }}
      onPointerLeave={clear}
    />
  );
}
