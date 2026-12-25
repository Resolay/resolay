type Repository = "first" | "second";
type Name = "old" | "new";
type Removal = { name: Name; repository: Repository | null };

const mutation = {};
const githubLinksOptions = {
  checkRemoval: true,
  checkUnderLock: true,
  keepRepository: true,
  ...mutation,
};

let holderOfOldName: Repository | null = "first";
let link: { by: "reader" | "person"; name: Name } | null = null;
let removal: Removal | null = null;
let removedByPerson = false;
let reading: { removed: boolean } | null = null;
let changes = 0;

const repositoryOf = (name: Name): Repository | null =>
  name === "new" ? "first" : holderOfOldName;

const nameOfFirst = (): Name | null =>
  holderOfOldName === "first"
    ? "old"
    : holderOfOldName === "second"
      ? "new"
      : null;

function firstWasRemoved(): boolean {
  if (removal === null) return false;
  return (removal.repository ?? repositoryOf(removal.name)) === "first";
}

export const beginRead = () => {
  if (reading || nameOfFirst() === null) return;
  reading = { removed: firstWasRemoved() };
};

export const commitLink = () => {
  if (!reading) return;
  const { removed } = reading;
  reading = null;
  const name = nameOfFirst();
  if (name === null || link) return;
  const known = githubLinksOptions.checkUnderLock ? firstWasRemoved() : removed;
  if (githubLinksOptions.checkRemoval && known) return;
  link = { by: "reader", name };
};

export const removeLink = () => {
  if (!link || removal) return;
  const repository = repositoryOf(link.name);
  if (repository === "second") return;
  removal = {
    name: link.name,
    repository: githubLinksOptions.keepRepository ? repository : null,
  };
  removedByPerson = true;
  link = null;
};

export const addLink = () => {
  const name = nameOfFirst();
  if (link || name === null) return;
  link = { by: "person", name };
};

export const changeList = (holder: Repository | null) => {
  if (changes === 2 || holder === holderOfOldName) return;
  if (holderOfOldName === "second") return;
  if (holderOfOldName === null && holder === "second") return;
  changes += 1;
  holderOfOldName = holder;
};

export const removedLinkStaysAway = () =>
  !(removedByPerson && link?.by === "reader");
