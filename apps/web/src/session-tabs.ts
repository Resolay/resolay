const channel = new BroadcastChannel("resolay-session");
export const startingOver = new AbortController();
let forgetThePerson = () => {};

function startOver(load: () => void): void {
  startingOver.abort();
  load();
  forgetThePerson();
}

export function startOverInEveryTab(path: string): void {
  channel.postMessage("changed");
  startOver(() => location.replace(path));
}

export function startOverWhenTold(forget: () => void): void {
  forgetThePerson = forget;
  window.addEventListener(
    "beforeunload",
    (event) => {
      if (startingOver.signal.aborted) event.stopImmediatePropagation();
    },
    { capture: true },
  );
  channel.addEventListener(
    "message",
    () => startOver(() => location.reload()),
    { signal: startingOver.signal },
  );
}
