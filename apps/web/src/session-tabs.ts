type SessionMessage = "changed" | "check";

const channel = new BroadcastChannel("resolay-session");
const startingOver = new AbortController();

export function tellOtherTabs(message: SessionMessage): void {
  channel.postMessage(message);
}

export function refuseRequestsWhileStartingOver(): void {
  startingOver.signal.throwIfAborted();
}

export function startOverWhenTheSessionChanges({
  forgetThePerson,
  personChanged,
}: {
  forgetThePerson: () => void;
  personChanged: () => Promise<boolean>;
}): void {
  const startOver = () => {
    startingOver.abort();
    window.addEventListener(
      "beforeunload",
      (event) => event.stopImmediatePropagation(),
      { capture: true },
    );
    forgetThePerson();
    location.reload();
  };
  channel.addEventListener(
    "message",
    async ({ data }: MessageEvent<SessionMessage>) => {
      if (data === "changed" || (await personChanged())) startOver();
    },
  );
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) startOver();
  });
}
