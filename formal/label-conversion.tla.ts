const mutation = {};
const options = { deletedTeamStatus: 409, ...mutation };

let lock: "free" | "delete" | "convert" = "free";
let deleted = false;
let deletedBeforeConversion = false;
let status = 0;

export const lockForDeletion = () => {
  if (!deleted && lock === "free") lock = "delete";
};
export const deleteTeam = () => {
  if (lock !== "delete") return;
  deleted = true;
  deletedBeforeConversion = status === 0;
  lock = "free";
};
export const lockForConversion = () => {
  if (status === 0 && lock === "free") lock = "convert";
};
export const convertLabels = () => {
  if (lock !== "convert") return;
  status = deleted ? options.deletedTeamStatus : 201;
  lock = "free";
};

export const conversionStatusFollowsDeletion = () =>
  status === 0 || status === (deletedBeforeConversion ? 409 : 201);
