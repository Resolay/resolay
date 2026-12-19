import { useEffect, useRef } from "react";

export function useFocusOnMount<Focused extends HTMLElement>() {
  const focused = useRef<Focused>(null);
  useEffect(() => {
    focused.current?.focus();
  }, []);
  return focused;
}
