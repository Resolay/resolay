import { Link, useRouter } from "@tanstack/react-router";
import { type ComponentProps, useEffect, useRef } from "react";
import { taskWritesUnderWay } from "../task-writes.ts";

export function TaskRowLink({
  identifier,
  ...props
}: Omit<ComponentProps<"a">, "href" | "target"> & { identifier: string }) {
  const router = useRouter();
  const timer = useRef<number>(undefined);
  const clear = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const destination = {
    to: "/tasks/$identifier",
    params: { identifier },
  } as const;
  const preload = (link: HTMLAnchorElement, pointing: boolean) => {
    const blocked = () =>
      taskWritesUnderWay() || (pointing && link.closest("[data-selecting]"));
    if (
      timer.current !== undefined ||
      blocked() ||
      router.options.defaultPreload !== "intent"
    )
      return;
    timer.current = window.setTimeout(() => {
      if (!link.isConnected || blocked()) clear();
      else void router.preloadRoute(destination).catch(() => {});
    }, router.options.defaultPreloadDelay);
  };
  return (
    <Link
      {...props}
      {...destination}
      onMouseEnter={(event) => event.preventDefault()}
      onFocus={(event) => {
        event.preventDefault();
        clear();
        preload(event.currentTarget, false);
      }}
      onBlur={clear}
      onPointerMove={(event) => {
        if (
          event.pointerType !== "touch" &&
          (event.movementX || event.movementY)
        )
          preload(event.currentTarget, true);
      }}
      onPointerLeave={clear}
    />
  );
}
