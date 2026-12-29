const mutation = {};
const options = { sharedSnapshot: true, ...mutation };

let publicTeam = true;
let description = "Public purpose";
let pending: { publicTeam: boolean; description: string } | null = null;
let disclosedPrivateText = false;

export const beginRead = () => {
  if (pending === null) pending = { publicTeam, description };
};

export const makePrivate = () => {
  publicTeam = false;
};

export const updatePrivateDescription = () => {
  if (!publicTeam) description = "Private purpose";
};

export const finishRead = () => {
  if (pending === null) return;
  const text = options.sharedSnapshot ? pending.description : description;
  if (pending.publicTeam && text === "Private purpose") {
    disclosedPrivateText = true;
  }
  pending = null;
};

export const privateDescriptionStaysPrivate = () => !disclosedPrivateText;
