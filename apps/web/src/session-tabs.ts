const channel = new BroadcastChannel("resolay-session");
export const startingOver = new AbortController();

export function tellOtherTabs(): void {
  channel.postMessage("changed");
}

export function startOverWhenTold(forgetThePerson: () => void): void {
  window.addEventListener(
    "beforeunload",
    (event) => {
      if (startingOver.signal.aborted) event.stopImmediatePropagation();
    },
    { capture: true },
  );
  const startOver = () => {
    startingOver.abort();
    location.reload();
    forgetThePerson();
  };
  channel.addEventListener("message", startOver, { once: true });
}
