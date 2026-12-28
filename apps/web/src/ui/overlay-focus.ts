let latestOverlay = 0;
const closedAt = new WeakMap<EventTarget, number>();

export function trackOverlayFocus(element: HTMLElement | null) {
  if (!element) return;
  latestOverlay += 1;
  return () => {
    closedAt.set(element, latestOverlay);
  };
}

export function preserveOverlayFocus(event: Event) {
  const closed = event.target && closedAt.get(event.target);
  if (closed && closed !== latestOverlay) event.preventDefault();
}
