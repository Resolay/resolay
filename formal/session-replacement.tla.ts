const mutation = {};
const replacementOptions = {
  lockBeforeMove: true,
  ...mutation,
};

let lockHolder: "registration" | "sign-in" | null = null;
let replaced: "live" | "ended" = "live";
let subscription: "none" | "replaced" | "new" = "none";
let registration: "idle" | "holds" | "registered" | "refused" = "idle";
let moved = false;
let signedIn = false;

export const holdSession = () => {
  if (registration !== "idle" || lockHolder) return;
  if (replaced === "ended") {
    registration = "refused";
    return;
  }
  registration = "holds";
  lockHolder = "registration";
};

export const commitRegistration = () => {
  if (registration !== "holds") return;
  registration = "registered";
  subscription = "replaced";
  lockHolder = null;
};

export const lockReplacedSession = () => {
  if (signedIn || lockHolder) return;
  if (!replacementOptions.lockBeforeMove && !moved) return;
  lockHolder = "sign-in";
};

export const moveSubscription = () => {
  if (signedIn || moved) return;
  if (replacementOptions.lockBeforeMove && lockHolder !== "sign-in") return;
  moved = true;
  if (subscription === "replaced") subscription = "new";
};

export const endReplacedSession = () => {
  if (lockHolder !== "sign-in" || !moved) return;
  if (subscription === "replaced") subscription = "none";
  replaced = "ended";
  lockHolder = null;
  signedIn = true;
};

export const registeredSubscriptionMoves = () =>
  !signedIn || registration !== "registered" || subscription === "new";
