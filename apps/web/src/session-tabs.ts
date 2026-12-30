const startSession = () => ({
  ended: false,
  replaced: new AbortController(),
  writtenTaskVersions: new Map<string, number>(),
});

type Session = ReturnType<typeof startSession>;

const channel = new BroadcastChannel("resolay-session");
const changed = "changed";
const signedInAgain = "signed-in-again";
const subscribers = new Set<() => void>();
export const startingOver = new AbortController();
let forgetThePerson: (nextPerson?: string) => void = () => {};
let person: string | undefined;
let session = startSession();

function startOver(load: () => void, nextPerson?: string): void {
  startingOver.abort();
  load();
  forgetThePerson(nextPerson);
}

export function startOverInEveryTab(path?: string, nextPerson?: string): void {
  channel.postMessage(changed);
  startOver(
    () => (path === undefined ? location.reload() : location.replace(path)),
    nextPerson,
  );
}

export const confirmedPerson = (): string | undefined => person;

export function confirmThePerson(id: string): void {
  if (person !== undefined && person !== id) startOver(() => location.reload());
  person = id;
  startingOver.signal.throwIfAborted();
}

export const currentSession = (): Session => session;

export const sessionEnded = (): boolean => session.ended;

export function onSessionChange(notify: () => void): () => void {
  subscribers.add(notify);
  return () => subscribers.delete(notify);
}

export function endSession(refused: Session): void {
  refused.ended = true;
  for (const notify of subscribers) notify();
}

export function replaceSession(): void {
  const { replaced } = session;
  session = startSession();
  replaced.abort();
  for (const notify of subscribers) notify();
}

export function signedInAgainInEveryTab(): void {
  channel.postMessage(signedInAgain);
  replaceSession();
}

export function startOverWhenTold(
  forget: (nextPerson?: string) => void,
  checkTheSession: () => Promise<boolean>,
): void {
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
    async ({ data }) => {
      if (person !== undefined && (await checkTheSession().catch(() => false)))
        return;
      if (data === changed && !startingOver.signal.aborted)
        startOver(() => location.reload());
    },
    { signal: startingOver.signal },
  );
}
