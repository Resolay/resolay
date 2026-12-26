import type {
  PullRequestDetails,
  PullRequestLink,
  TaskDetail,
} from "@resolay/schema";
import { useRef, useState } from "react";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import { useTaskWrite } from "../screens/task.tsx";
import { usePageCommands } from "../shell/command-host.tsx";
import { Button } from "./button.tsx";
import { DetailDisclosure } from "./detail-properties.tsx";
import { Dialog, DialogContent } from "./dialog.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { PullRequestIcon, VerdictIcon } from "./icons.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { TextField } from "./text-field.tsx";
import { useOnline } from "./use-online.ts";

type Editor = { link: PullRequestLink | null; opener?: HTMLElement | null };

const nameOf = ({ repository, number }: PullRequestLink) =>
  `${repository}#${number}`;

export function PullRequests({ task }: { task: TaskDetail }) {
  const write = useTaskWrite(task);
  const editable = useOnline();
  const [expanded, setExpanded] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const linkButton = useRef<HTMLButtonElement>(null);
  const links = task.pullRequests ?? [];
  const add = () => setEditor({ link: null });
  const command = {
    id: "link-pull-request",
    label: "Link pull request…",
    run: () => {
      setExpanded(true);
      add();
    },
  };
  usePageCommands(task.identifier, () => (editable ? [command] : []));
  return (
    <DetailDisclosure
      label="Pull requests"
      expanded={expanded}
      onToggle={() => setExpanded((wasExpanded) => !wasExpanded)}
      error={write.error}
    >
      {links.length === 0 ? (
        <p className="text-[13px] text-ink-muted">No linked pull requests.</p>
      ) : (
        <ul className="grid gap-1">
          {links.map((link) => (
            <li key={link.url} className="flex items-start gap-1">
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="grid min-w-0 flex-1 rounded-md px-2 py-1.5 text-[13px] wrap-anywhere hover:bg-hover"
              >
                <span className="font-mono text-xs">{nameOf(link)}</span>{" "}
                {link.details ? <Details {...link.details} /> : null}
                {link.title === link.details?.title ? null : (
                  <span className="text-ink-muted">{link.title}</span>
                )}
                {link.automatic ? (
                  <span className="text-xs text-ink-muted">
                    Added automatically
                  </span>
                ) : null}
              </a>
              {editable ? (
                <RowActions
                  label={`Actions for ${nameOf(link)}`}
                  choices={{
                    "Edit title…": (opener) => setEditor({ link, opener }),
                    "Remove link": () => {
                      linkButton.current?.focus();
                      write.mutate(() => ({ removePullRequests: [link.url] }));
                    },
                  }}
                />
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {editable ? (
        <Button ref={linkButton} className="justify-self-start" onClick={add}>
          {command.label}
        </Button>
      ) : null}
      <Dialog open={editor !== null} onOpenChange={() => setEditor(null)}>
        {editor === null ? null : (
          <LinkForm
            task={task}
            link={editor.link}
            onDone={() => setEditor(null)}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const { opener } = editor;
              (opener?.isConnected ? opener : linkButton.current)?.focus();
            }}
          />
        )}
      </Dialog>
    </DetailDisclosure>
  );
}

const stateLabels = { open: "Open", closed: "Closed", merged: "Merged" };
const verdicts = {
  approved: { verdict: "good", label: "Approved" },
  changesRequested: { verdict: "bad", label: "Changes requested" },
  requested: { verdict: "waiting", label: "Review requested" },
  passing: { verdict: "good", label: "Checks passing" },
  failing: { verdict: "bad", label: "Checks failing" },
  pending: { verdict: "waiting", label: "Checks pending" },
} as const;

function Details({ title, state, draft, review, checks }: PullRequestDetails) {
  return (
    <>
      <span>{title}</span>{" "}
      <span className="flex flex-wrap gap-x-2 text-xs text-ink-muted">
        <span className="flex items-center gap-1">
          <PullRequestIcon state={state} />
          {draft && state === "open" ? "Draft" : stateLabels[state]}
        </span>{" "}
        {[review, checks].map((value) =>
          value === "none" ? null : (
            <span key={value} className="flex items-center gap-1">
              <VerdictIcon verdict={verdicts[value].verdict} />
              {verdicts[value].label}{" "}
            </span>
          ),
        )}
      </span>
    </>
  );
}

type Choice = (opener: HTMLElement) => void;

export function RowActions({
  label,
  choices,
}: {
  label: string;
  choices: Record<string, Choice>;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<Choice>(null);
  return (
    <Menu>
      <MenuTrigger
        ref={trigger}
        aria-label={label}
        className="grid size-8 shrink-0 place-items-center rounded-md text-base text-ink-muted hover:bg-hover hover:text-ink"
      >
        <span aria-hidden>⋯</span>
      </MenuTrigger>
      <MenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (!chosen.current || !trigger.current) return;
          event.preventDefault();
          chosen.current(trigger.current);
          chosen.current = null;
        }}
      >
        {Object.entries(choices).map(([label, choose]) => (
          <MenuItem
            key={label}
            onSelect={() => {
              chosen.current = choose;
            }}
          >
            {label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function LinkForm({
  task,
  link,
  onDone,
  onCloseAutoFocus,
}: {
  task: TaskDetail;
  link: PullRequestLink | null;
  onDone: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const write = useTaskWrite(task);
  const removalIn = ({ pullRequests }: TaskDetail) =>
    link && !pullRequests?.some(({ url }) => url === link.url)
      ? new Error("This link was removed, so its title cannot be changed.")
      : null;
  const error = removalIn(task) ?? write.error;
  const errors = fieldErrors(error);
  const urlError = errorAt(errors, "/pullRequests/0/url");
  const titleError = errorAt(errors, "/pullRequests/0/title");
  return (
    <DialogContent
      title={link ? "Edit title" : "Link pull request"}
      {...(link ? { description: nameOf(link) } : {})}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const url = link?.url ?? textOf(form, "url").trim();
          const title = textOf(form, "title").trim();
          const pullRequest = link || title ? { url, title } : { url };
          write.mutate(
            (seen) => {
              const removal = removalIn(seen);
              if (removal) throw removal;
              return { pullRequests: [pullRequest] };
            },
            { onSuccess: onDone },
          );
        }}
      >
        {link ? null : (
          <TextField
            label="Address"
            name="url"
            required
            autoComplete="off"
            placeholder="https://github.com/acme/web/pull/128"
            error={urlError}
          />
        )}
        <TextField
          label={link ? "Title" : "Title (optional)"}
          name="title"
          required={link !== null}
          autoComplete="off"
          defaultValue={link?.title ?? ""}
          error={titleError}
        />
        <ErrorAlert error={urlError || titleError ? null : error} />
        <Button type="submit" variant="primary">
          {link ? "Save" : "Link"}
        </Button>
      </form>
    </DialogContent>
  );
}
