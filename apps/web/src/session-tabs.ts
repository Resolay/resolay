const channel = new BroadcastChannel("resolay-session");
export const startingOver = new AbortController();
let forgetThePerson = () => {};
let person: string | undefined;

function startOver(load: () => void): void {
  startingOver.abort();
  load();
  forgetThePerson();
}

export function startOverInEveryTab(path: string): void {
  channel.postMessage("changed");
  startOver(() => location.replace(path));
}

export const confirmedPerson = (): string | undefined => person;

export function confirmThePerson(id: string): void {
  if (person !== undefined && person !== id) startOver(() => location.reload());
  person = id;
  startingOver.signal.throwIfAborted();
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
