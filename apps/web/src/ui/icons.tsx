import type { NotificationType, PullRequestDetails } from "@resolay/schema";
import type { Due } from "../due.ts";

function LineIcon({
  d,
  className = "",
  label,
}: {
  d: string;
  className?: string;
  label?: string | undefined;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      role="img"
      aria-label={label}
      aria-hidden={label === undefined}
      className={`size-4 shrink-0 ${className}`}
    >
      <path
        d={d}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ComposeIcon() {
  return (
    <LineIcon d="M8.5 2.75H4.25a1.5 1.5 0 0 0-1.5 1.5v7.5a1.5 1.5 0 0 0 1.5 1.5h7.5a1.5 1.5 0 0 0 1.5-1.5V7.5M11.75 2.25l2 2L8.5 9.5l-2.5.5.5-2.5z" />
  );
}

export function MenuIcon() {
  return <LineIcon d="M2.5 4h11M2.5 8h11M2.5 12h11" />;
}

export function PeekIcon() {
  return <LineIcon d="M2 8q6-7 12 0-6 7-12 0m6-1.5a1.5 1.5 0 1 1-.1 0" />;
}

const views =
  "M8 2.5 13.5 5.5 8 8.5 2.5 5.5zM2.5 8.5l5.5 3 5.5-3M2.5 11l5.5 3 5.5-3";
export const ViewsIcon = () => <LineIcon className="size-3.5" d={views} />;

const star =
  "m8 2 1.85 3.75 4.15.6-3 2.92.7 4.13L8 11.45 4.3 13.4l.7-4.13-3-2.92 4.15-.6z";
export const StarIcon = ({ filled }: { filled: boolean }) => (
  <LineIcon className={filled ? "[&>path]:fill-current" : ""} d={star} />
);

const target =
  "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11M8 6a2 2 0 1 0 0 4 2 2 0 0 0 0-4";
export const OutcomeIcon = ({
  className = "size-3.5",
}: {
  className?: string;
}) => <LineIcon className={className} d={target} />;

export const ReactionIcon = () => (
  <LineIcon d="M13.3 9.5a5.5 5.5 0 1 1-6.8-6.8M5.8 9.2a2.7 2.7 0 0 0 4.4 0M6.2 6.5h.01M9.8 6.5h.01M12.5 2v4M10.5 4h4" />
);

const branch =
  "M4.5 5.5v5m0-5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm0 8a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z";
const unmerged = `${branch}m7 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zm0-3`;

const pullRequestShapes: Record<PullRequestDetails["state"], string> = {
  open: `${unmerged}v-4a2 2 0 0 0-2-2h-2m1.75-1.75L7.5 4.5l1.75 1.75`,
  closed: `${unmerged}v-3M9.75 2.75l3.5 3.5m0-3.5l-3.5 3.5`,
  merged: `${branch}M11.5 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM10 8C6.5 8 4.5 7 4.5 5.5`,
};

export function PullRequestIcon({
  state,
  draft,
}: {
  state: PullRequestDetails["state"] | null | undefined;
  draft?: boolean | undefined;
}) {
  return (
    <LineIcon
      className={state === "open" && !draft ? "text-accent-text" : ""}
      d={
        draft
          ? `${unmerged}M11.5 3v1m0 3v1`
          : pullRequestShapes[state ?? "open"]
      }
    />
  );
}

const dueShapes: Record<Due, string> = {
  overdue: "M8 2.5 14 13H2zM8 6.5v3M8 11.25v.01",
  soon: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11M8 5v3l2 1.5",
  later: "M3 3.5h10v10H3zM3 6.5h10M5.5 2v2.5m5-2.5v2.5",
};

export function DueIcon({ due }: { due: Due }) {
  return <LineIcon className="size-3.5" d={dueShapes[due]} />;
}

export function WaitingIcon() {
  const d = "M4 2h8M4 14h8M5 2c0 4 6 8 6 12M11 2c0 4-6 8-6 12";
  return <LineIcon className="size-3.5" d={d} />;
}

export function HandoffIcon() {
  return (
    <LineIcon
      className="mr-1 inline-block size-3 align-middle"
      d="M3 3.5v3a3 3 0 0 0 3 3h7m-3-3 3 3-3 3"
    />
  );
}

export function BlockedIcon() {
  const d = "M5.5 2h5L14 5.5v5L10.5 14h-5L2 10.5v-5zM5.5 8h5";
  return <LineIcon className="size-3.5" d={d} />;
}

const verdictShapes = {
  good: "M3.5 8.5l3 3 6-6.5",
  bad: "M4.5 4.5l7 7m0-7l-7 7",
  waiting: "M8 4.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7",
};

export function VerdictIcon({
  verdict,
}: {
  verdict: keyof typeof verdictShapes;
}) {
  return (
    <LineIcon
      className={verdict === "bad" ? "text-danger" : ""}
      d={verdictShapes[verdict]}
    />
  );
}

export function InboxIcon() {
  return (
    <LineIcon
      className="mx-px"
      d="M2.5 9.25 4.25 3.5h7.5l1.75 5.75v2.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1zM2.5 9.25h3l1 1.5h3l1-1.5h3"
    />
  );
}

export function MyTasksIcon() {
  return (
    <LineIcon
      className="mx-px"
      d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11M5.5 8.25l1.75 1.75 3.25-3.75"
    />
  );
}

export const AgentsIcon = () => (
  <LineIcon
    className="mx-px"
    d="M8 4V2m-1 0h2M4 4h8a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM6 8v1m4-1v1M1.5 8H3m10 0h1.5"
  />
);

export const ActivityIcon = () => (
  <LineIcon className="mx-px" d="M2 8h3l2-4 2.5 8L11 8h3" />
);

export const SettingsIcon = () => (
  <LineIcon
    className="mx-px"
    d="M6.5 2h3l.35 1.65 1.35.8 1.6-.53 1.5 2.6L13 7.65v1.5l1.3 1.13-1.5 2.6-1.6-.53-1.35.8-.35 1.65h-3l-.35-1.65-1.35-.8-1.6.53-1.5-2.6L3 9.15v-1.5L1.7 6.52l1.5-2.6 1.6.53 1.35-.8L6.5 2ZM10 8.4a2 2 0 1 0-4 0 2 2 0 0 0 4 0Z"
  />
);

export function PrivateTeamIcon({ label }: { label?: string }) {
  return (
    <LineIcon
      label={label}
      className="text-ink-muted"
      d="M4 7.5h8a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1M5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5"
    />
  );
}

const person =
  "M6.5 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M2 13.5a4.5 4.5 0 0 1 9 0";
const bubble =
  "M3.5 2.75h9a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H7.5l-3 2.5v-2.5h-1a1.5 1.5 0 0 1-1.5-1.5v-5a1.5 1.5 0 0 1 1.5-1.5";

const notificationShapes: Record<NotificationType, string> = {
  taskAssignedToYou: `${person}M13 5v4M11 7h4`,
  taskDelegatedToYou: "M2.5 8h8M7.25 4.75 10.5 8l-3.25 3.25M13.5 3.5v9",
  taskReturnedToYou: "M5.5 3 2.5 6l3 3M2.5 6h7.25a3.5 3.5 0 0 1 0 7H6",
  taskUnassignedFromYou: `${person}M11 7h4`,
  taskMention:
    "M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0v.75a1.5 1.5 0 0 0 3 0V8a5.5 5.5 0 1 0-2.25 4.4",
  taskCommentMention: `${bubble}M8 4.75v2M8 8.75v.01`,
  taskNewComment: bubble,
  taskStatusChanged:
    "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11M8 5.5a2.5 2.5 0 0 1 0 5z",
  taskPriorityUrgent:
    "M4 2.5h8A1.5 1.5 0 0 1 13.5 4v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 12V4A1.5 1.5 0 0 1 4 2.5M8 5v3.5M8 11v.01",
  taskUnblocked:
    "M4 7.5h8a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1M5.5 7.5V5a2.5 2.5 0 0 1 4.9-.7",
  pullRequestMerged: pullRequestShapes.merged,
  pullRequestClosed: pullRequestShapes.closed,
  pullRequestChecksFailed: pullRequestShapes.open,
  pullRequestChangesRequested: pullRequestShapes.open,
  pullRequestApproved: pullRequestShapes.open,
};

export function NotificationIcon({ type }: { type: NotificationType }) {
  return (
    <LineIcon className="mt-0.5 text-ink-muted" d={notificationShapes[type]} />
  );
}

export function TeamTile({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="grid size-4.5 shrink-0 place-items-center rounded border border-line text-[10px] font-semibold"
    >
      {Array.from(name)[0]?.toUpperCase()}
    </span>
  );
}
