import { meRoute } from "@resolay/schema";
import { savedAnswerReasonOf } from "./offline.ts";

type SessionMessage = "changed" | "check";

const channel = new BroadcastChannel("resolay-session");
const startingOver = new AbortController();
let person: string | undefined;
let startOver = () => {};

export function rememberPerson(id: string | undefined): void {
  person = id;
}

export function tellOtherTabs(message: SessionMessage): void {
  channel.postMessage(message);
}

export function refuseWhileStartingOver(): void {
  startingOver.signal.throwIfAborted();
}

export async function followThePerson(
  request: Request,
  response: Response,
  checkPerson: () => void,
): Promise<void> {
  const readsMe =
    request.method === "GET" && new URL(request.url).pathname === meRoute.path;
  if (response.status === 401 && person !== undefined) {
    tellOtherTabs("check");
    if (readsMe) startOver();
    else checkPerson();
  }
  if (readsMe && response.ok) {
    const { id }: { id: string } = await response.clone().json();
    person ??= id;
    if (id !== person && savedAnswerReasonOf(response) === null) startOver();
  }
  refuseWhileStartingOver();
}

export function startOverWhenTheSessionChanges({
  forgetThePerson,
  checkPerson,
}: {
  forgetThePerson: () => void;
  checkPerson: () => void;
}): void {
  startOver = () => {
    startingOver.abort();
    window.addEventListener(
      "beforeunload",
      (event) => event.stopImmediatePropagation(),
      { capture: true },
    );
    try {
      forgetThePerson();
    } finally {
      location.reload();
    }
  };
  channel.addEventListener(
    "message",
    ({ data }: MessageEvent<SessionMessage>) => {
      if (data === "changed") startOver();
      else checkPerson();
    },
  );
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) checkPerson();
  });
}
