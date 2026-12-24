import type { PullRequestLink, TaskDetail } from "@resolay/schema";
import { useRef, useState } from "react";
import { errorAt, fieldErrors, textOf } from "../forms.ts";
import type { TaskWrite } from "../screens/task.tsx";
import { usePageCommands } from "../shell/command-host.tsx";
import { Button } from "./button.tsx";
import { DetailDisclosure } from "./detail-properties.tsx";
import { Dialog, DialogContent } from "./dialog.tsx";
import { ErrorAlert } from "./form-alert.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu.tsx";
import { TextField } from "./text-field.tsx";
import { useOnline } from "./use-online.ts";

type SectionProps = { task: TaskDetail; write: TaskWrite };
type Editor = { link: PullRequestLink | null; opener: HTMLElement | null };
type FormProps = { editor: Editor; write: TaskWrite; onDone: () => void };

const nameOf = ({ repository, number }: PullRequestLink) =>
  `${repository}#${number}`;

export function PullRequests({ task, write }: SectionProps) {
  const editable = useOnline();
  const [expanded, setExpanded] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const linkButton = useRef<HTMLButtonElement>(null);
  const links = task.pullRequests ?? [];
  const edit = (next: Editor | null) => {
    write.clearError();
    setEditor(next);
  };
  const add = () => edit({ link: null, opener: linkButton.current });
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
      error={editor === null ? write.error : null}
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
                <span className="text-ink-muted">{link.title}</span>
              </a>
              {editable ? (
                <LinkActions
                  name={nameOf(link)}
                  onEdit={(opener) => edit({ link, opener })}
                  onRemove={() => {
                    linkButton.current?.focus();
                    write.mutate(() => ({ removePullRequests: [link.url] }));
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
      <Dialog open={editor !== null} onOpenChange={() => edit(null)}>
        {editor === null ? null : (
          <LinkForm
            editor={editor}
            write={write}
            onDone={() => setEditor((now) => (now === editor ? null : now))}
          />
        )}
      </Dialog>
    </DetailDisclosure>
  );
}

function LinkActions({
  name,
  onEdit,
  onRemove,
}: {
  name: string;
  onEdit: (opener: HTMLElement | null) => void;
  onRemove: () => void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const chosen = useRef<typeof onEdit>(null);
  const choices = { "Edit title…": onEdit, "Remove link": onRemove };
  return (
    <Menu>
      <MenuTrigger
        ref={trigger}
        aria-label={`Actions for ${name}`}
        className="grid size-8 shrink-0 place-items-center rounded-md text-base text-ink-muted hover:bg-hover hover:text-ink"
      >
        <span aria-hidden>⋯</span>
      </MenuTrigger>
      <MenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          if (chosen.current === null) return;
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

function LinkForm({ editor: { link, opener }, write, onDone }: FormProps) {
  const errors = fieldErrors(write.error);
  const urlError = errorAt(errors, "/pullRequests/0/url");
  const titleError = errorAt(errors, "/pullRequests/0/title");
  return (
    <DialogContent
      title={link ? `Edit the title of ${nameOf(link)}` : "Link pull request"}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        opener?.focus();
      }}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const url = link?.url ?? textOf(form, "url").trim();
          const title = textOf(form, "title").trim();
          const pullRequest = link || title ? { url, title } : { url };
          write.mutate(() => ({ pullRequests: [pullRequest] }), {
            onSuccess: onDone,
          });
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
        <ErrorAlert error={urlError || titleError ? null : write.error} />
        <Button type="submit" variant="primary">
          {link ? "Save" : "Link"}
        </Button>
      </form>
    </DialogContent>
  );
}
