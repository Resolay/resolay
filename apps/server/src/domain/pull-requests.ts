import {
  type ActorId,
  type PullRequestDetails,
  type PullRequestLink,
  type PullRequestLinkKind,
  type PullRequestStage,
  type PullRequestStatuses,
  pullRequestsPerTask,
  pullRequestUrlPattern,
  type StatusId,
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
  kind: PullRequestLinkKind | null;
  details?: PullRequestDetails | null;
};

export type LinkEdits = {
  stored: readonly StoredLink[];
  edits: PullRequestEdits;
  kind?: PullRequestLinkKind;
};

export type LinkPlan = {
  removed: string[];
  saved: StoredLink[];
  history: TaskChanges[];
  live: Pick<PullRequestLink, "url" | "title">[];
};

export type StagedLink = {
  url: string;
  closes: boolean;
  stage: PullRequestStage;
};

const statusesFrom = {
  draft: ["draft"],
  opened: ["opened", "draft"],
  review: ["review", "opened", "draft"],
  merged: ["merged"],
} as const satisfies Record<PullRequestStage, readonly PullRequestStage[]>;

export function decidingLink(
  links: readonly StagedLink[],
): StagedLink | undefined {
  const open = links.filter(({ stage }) => stage !== "merged");
  const [closing] = links.filter(({ closes }) => closes);
  if (closing && !open.some(({ closes }) => closes)) return closing;
  const height = ({ stage }: StagedLink) => statusesFrom[stage].length;
  return open.toSorted((a, b) => height(a) - height(b))[0];
}

export function statusAtStage(
  stage: PullRequestStage | null,
  chosen: PullRequestStatuses,
): StatusId | null {
  const stages = stage ? statusesFrom[stage] : [];
  return stages.map((each) => chosen[each]).find((id) => id !== null) ?? null;
}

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

export function linksInOrder(stored: readonly StoredLink[]): PullRequestLink[] {
  const order = (link: StoredLink) => link.createdAt + link.url;
  return stored
    .toSorted((a, b) => (order(a) < order(b) ? -1 : 1))
    .map((link) => {
      const { owner, name, number } = addressOf(link.url);
      return {
        url: link.url,
        repository: `${owner}/${name}`,
        number,
        title: link.title,
        addedById: link.createdBy,
        addedAt: link.createdAt,
        details: link.details ?? null,
        automatic: link.kind !== null,
        kind: link.kind ?? "closes",
      };
    });
}

export function editLinks(
  { stored, edits, kind }: LinkEdits,
  by: ActorId,
  at: string,
): LinkPlan | { problem: "too-many-pull-requests" } {
  const before = new Map(stored.map((link) => [link.url, link]));
  const links = new Map(before);
  const dropped = (edits.removePullRequests ?? [])
    .map(canonical)
    .filter((url) => links.delete(url));
  for (const { url: given, title } of edits.pullRequests ?? []) {
    const url = canonical(given);
    const link = links.get(url) ?? {
      url,
      title: null,
      createdBy: by,
      createdAt: at,
      kind: kind ?? null,
    };
    links.set(url, title === undefined ? link : { ...link, title });
  }
  const live = linksInOrder([...links.values()]);
  if (live.length > pullRequestsPerTask) {
    return { problem: "too-many-pull-requests" };
  }
  const added = (url: string) => dropped.includes(url) || !before.has(url);
  const saved = [...links.values()].filter(
    (link) => added(link.url) || before.get(link.url)?.title !== link.title,
  );
  return {
    removed: dropped,
    saved,
    history: [
      ...dropped.map((url) => ({ from: url, to: null })),
      ...saved
        .filter((link) => added(link.url))
        .map((link) => ({ from: null, to: link.url })),
    ].map((pullRequest) => ({ pullRequest })),
    live: live.map(({ url, title }) => ({ url, title })),
  };
}
