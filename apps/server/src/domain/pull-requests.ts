import {
  type ActorId,
  type PullRequestLink,
  pullRequestsPerTask,
  pullRequestUrlPattern,
  type TaskChanges,
  type UpdateTask,
} from "@resolay/schema";

export type PullRequestField = "pullRequests" | "removePullRequests";
export type PullRequestEdits = Pick<UpdateTask, PullRequestField>;

export type StoredLink = {
  url: string;
  title: string | null;
  createdBy: ActorId;
  createdAt: string;
  removedBy: ActorId | null;
  removedAt: string | null;
};

export type LinkEdits = {
  stored: readonly StoredLink[];
  edits: PullRequestEdits;
};

export type LinkPlan = {
  saved: StoredLink[];
  history: TaskChanges[];
  live: Pick<PullRequestLink, "url" | "title">[];
};

export function addressOf(url: string) {
  const [, owner = "", name = "", number] =
    pullRequestUrlPattern.exec(url) ?? [];
  return {
    owner: owner.toLowerCase(),
    name: name.toLowerCase(),
    number: Number(number),
  };
}

export const urlOf = ({ owner, name, number }: ReturnType<typeof addressOf>) =>
  `https://github.com/${owner}/${name}/pull/${number}`;

export const canonical = (url: string) => urlOf(addressOf(url));

export function liveLinks(stored: readonly StoredLink[]): PullRequestLink[] {
  const order = (link: StoredLink) => link.createdAt + link.url;
  return stored
    .filter((link) => link.removedAt === null)
    .sort((a, b) => (order(a) < order(b) ? -1 : 1))
    .map((link) => {
      const { owner, name, number } = addressOf(link.url);
      return {
        url: link.url,
        repository: `${owner}/${name}`,
        number,
        title: link.title,
        addedById: link.createdBy,
        addedAt: link.createdAt,
        details: null,
      };
    });
}

export function editLinks(
  { stored, edits }: LinkEdits,
  by: ActorId,
  at: string,
): LinkPlan | { problem: "too-many-pull-requests" } {
  const links = new Map(stored.map((link) => [link.url, link]));
  const saved = new Set<string>();
  const history: TaskChanges[] = [];
  const save = (link: StoredLink, pullRequest?: TaskChanges["pullRequest"]) => {
    links.set(link.url, link);
    saved.add(link.url);
    if (pullRequest) history.push({ pullRequest });
  };
  for (const url of (edits.removePullRequests ?? []).map(canonical)) {
    const link = links.get(url);
    if (link?.removedAt === null) {
      save({ ...link, removedBy: by, removedAt: at }, { from: url, to: null });
    }
  }
  for (const { url: given, title } of edits.pullRequests ?? []) {
    const url = canonical(given);
    const link = links.get(url);
    if (link?.removedAt !== null) {
      const added = { url, title: title ?? null, createdBy: by, createdAt: at };
      save(
        { ...added, removedBy: null, removedAt: null },
        { from: null, to: url },
      );
    } else if (title !== undefined && title !== link.title) {
      save({ ...link, title });
    }
  }
  const live = liveLinks([...links.values()]);
  if (live.length > pullRequestsPerTask) {
    return { problem: "too-many-pull-requests" };
  }
  return {
    saved: [...saved].flatMap((url) => links.get(url) ?? []),
    history,
    live: live.map(({ url, title }) => ({ url, title })),
  };
}
