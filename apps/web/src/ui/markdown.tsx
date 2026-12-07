import type { Project } from "@resolay/schema";
import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { Node } from "prosemirror-model";
import { EditorState, Plugin, type Transaction } from "prosemirror-state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  type NodeViewConstructor,
} from "prosemirror-view";
import {
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  membersQuery,
  projectsQuery,
  projectTasksQuery,
  taskTitleQuery,
} from "../api.ts";
import { editingPlugins } from "../markdown/editing.ts";
import { parseMarkdown, serializeMarkdown } from "../markdown/format.ts";
import { pasteText } from "../markdown/paste.ts";
import { type MarkdownLookup, renderMarkdown } from "../markdown/render.tsx";
import {
  applyMention,
  applySlash,
  dismiss,
  dismissedTriggers,
  mentionMatches,
  type Person,
  slashMatches,
  type TaskOption,
  type Trigger,
  triggerAt,
} from "../markdown/suggest.ts";
import { usePersonNames } from "../names.ts";

export function Markdown({ source }: { source: string }) {
  const lookup: MarkdownLookup = {
    origin: window.location.origin,
    personName: usePersonNames(),
    taskLink: (identifier) => <TaskLink identifier={identifier} />,
  };
  return <div className="markdown">{renderMarkdown(source, lookup)}</div>;
}

function TaskLink({ identifier }: { identifier: string }) {
  const { data: title } = useQuery(taskTitleQuery(identifier));
  return (
    <Link to="/tasks/$identifier" params={{ identifier }} className="md-task">
      <span className="font-mono text-xs text-ink-muted">{identifier}</span>
      {title === undefined ? null : ` ${title}`}
    </Link>
  );
}

export type MentionSource = {
  people: readonly Person[];
  tasks: readonly TaskOption[];
  projectKeys: readonly string[];
  personName: (handle: string) => string | undefined;
};

export function useMentionSource(project: Project): MentionSource {
  const { data: members } = useSuspenseQuery(membersQuery(project.key));
  const { data: projects } = useSuspenseQuery(projectsQuery);
  const { data: tasks = [] } = useQuery(projectTasksQuery(project.key));
  return {
    people: members
      .filter(({ actor }) => actor.deactivatedAt === null)
      .map(({ actor }) => ({ handle: actor.handle, name: actor.displayName })),
    tasks: tasks.map(({ identifier, title }) => ({ identifier, title })),
    projectKeys: projects.map(({ key }) => key),
    personName: usePersonNames(),
  };
}

export type MarkdownEditorHandle = {
  setMarkdown: (markdown: string) => void;
  focus: () => void;
};

export type MarkdownEditorProps = {
  label: { "aria-label": string } | { "aria-labelledby": string };
  defaultValue: string;
  mentions: MentionSource;
  placeholder?: string;
  variant?: "field" | "bare";
  invalid?: boolean;
  onChange?: (markdown: string) => void;
  onBlur?: () => void;
  onSubmit?: () => void;
  ref?: Ref<MarkdownEditorHandle>;
};

type MenuItem = {
  key: string;
  label: ReactNode;
  run: (state: EditorState) => Transaction | null;
};

type Menu = {
  trigger: Trigger;
  items: MenuItem[];
  active: number;
  top: number;
  left: number;
};

const menuSteps: Record<string, number> = { ArrowDown: 1, ArrowUp: -1 };

const placeholderPlugin = (placeholder: () => string | undefined) =>
  new Plugin({
    props: {
      decorations: (state) => {
        const first = state.doc.firstChild;
        const text = placeholder();
        if (
          text === undefined ||
          state.doc.childCount !== 1 ||
          first === null ||
          !first.isTextblock ||
          first.content.size > 0
        ) {
          return null;
        }
        return DecorationSet.create(state.doc, [
          Decoration.node(0, first.nodeSize, {
            class: "md-placeholder",
            "data-placeholder": text,
          }),
        ]);
      },
    },
  });

const checklistItem: NodeViewConstructor = (initial, view, getPos) => {
  const dom = document.createElement("li");
  if (initial.attrs.checked === null) {
    return {
      dom,
      contentDOM: dom,
      update: (next) =>
        next.type === initial.type && next.attrs.checked === null,
    };
  }
  let node: Node = initial;
  const box = document.createElement("input");
  box.type = "checkbox";
  box.contentEditable = "false";
  box.setAttribute("aria-label", "Done");
  const content = document.createElement("div");
  const show = () => {
    box.checked = node.attrs.checked;
    dom.dataset.checked = String(node.attrs.checked);
  };
  show();
  box.addEventListener("mousedown", (event) => event.preventDefault());
  box.addEventListener("click", () => {
    const pos = getPos();
    if (pos === undefined) return;
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, {
        checked: !node.attrs.checked,
      }),
    );
  });
  dom.append(box, content);
  return {
    dom,
    contentDOM: content,
    update: (next) => {
      if (next.type !== node.type || next.attrs.checked === null) return false;
      node = next;
      show();
      return true;
    },
    stopEvent: (event) => event.target === box,
    ignoreMutation: (mutation) =>
      mutation.target === box ||
      (mutation.type === "attributes" && mutation.target === dom),
  };
};

export function MarkdownEditor({
  label,
  defaultValue,
  mentions,
  placeholder,
  variant = "field",
  invalid = false,
  onChange,
  onBlur,
  onSubmit,
  ref,
}: MarkdownEditorProps) {
  const frame = useRef<HTMLDivElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const chooseRef = useRef<(item: MenuItem) => void>(() => {});
  const latest = useRef({ mentions, placeholder, onChange, onBlur, onSubmit });
  const menuRef = useRef<Menu | null>(null);
  const [menu, setMenuState] = useState<Menu | null>(null);
  const initial = useRef({
    defaultValue,
    label,
    submits: onSubmit !== undefined,
  });

  useLayoutEffect(() => {
    latest.current = { mentions, placeholder, onChange, onBlur, onSubmit };
  });

  useImperativeHandle(ref, () => ({
    setMarkdown: (markdown) => {
      const current = view.current;
      if (current === null) return;
      current.updateState(
        EditorState.create({
          doc: parseMarkdown(markdown),
          plugins: current.state.plugins,
        }),
      );
    },
    focus: () => view.current?.focus(),
  }));

  useEffect(() => {
    const element = mount.current;
    const positioned = frame.current;
    if (element === null || positioned === null) return;
    const setMenu = (next: Menu | null) => {
      menuRef.current = next;
      setMenuState(next);
    };
    const itemsFor = (trigger: Trigger): MenuItem[] => {
      if (trigger.kind === "slash") {
        return slashMatches(trigger.query).map((item) => ({
          key: item.label,
          label: item.label,
          run: (state) => applySlash(state, trigger, item),
        }));
      }
      const { people, tasks } = latest.current.mentions;
      return mentionMatches(trigger.query, people, tasks).map((option) => ({
        key: option.kind === "person" ? `@${option.handle}` : option.identifier,
        label:
          option.kind === "person" ? (
            <>
              {option.name}{" "}
              <span className="text-ink-faint">@{option.handle}</span>
            </>
          ) : (
            <>
              <span className="font-mono text-xs text-ink-muted">
                {option.identifier}
              </span>{" "}
              {option.title}
            </>
          ),
        run: (state) =>
          applyMention(state, trigger, option, window.location.origin),
      }));
    };
    const refreshMenu = (editor: EditorView) => {
      const trigger = editor.hasFocus() ? triggerAt(editor.state) : null;
      const items = trigger === null ? [] : itemsFor(trigger);
      if (trigger === null || items.length === 0) {
        setMenu(null);
        return;
      }
      const caret = editor.coordsAtPos(trigger.from);
      const box = positioned.getBoundingClientRect();
      const previous = menuRef.current;
      setMenu({
        trigger,
        items,
        active:
          previous?.trigger.from === trigger.from
            ? Math.min(previous.active, items.length - 1)
            : 0,
        top: caret.bottom - box.top + 4,
        left: caret.left - box.left,
      });
    };
    const choose = (editor: EditorView, item: MenuItem) => {
      const tr = item.run(editor.state);
      if (tr !== null) editor.dispatch(tr.scrollIntoView());
      editor.focus();
    };
    const editor: EditorView = new EditorView(
      { mount: element },
      {
        state: EditorState.create({
          doc: parseMarkdown(initial.current.defaultValue),
          plugins: [
            ...editingPlugins(
              initial.current.submits
                ? () => {
                    latest.current.onSubmit?.();
                    return true;
                  }
                : null,
            ),
            dismissedTriggers,
            placeholderPlugin(() => latest.current.placeholder),
          ],
        }),
        attributes: {
          ...initial.current.label,
          role: "textbox",
          "aria-multiline": "true",
          class: "markdown md-editor",
        },
        nodeViews: {
          list_item: checklistItem,
          mention: (node) => {
            const dom = document.createElement("span");
            dom.className = "md-mention";
            dom.dataset.mention = node.attrs.handle;
            dom.textContent =
              latest.current.mentions.personName(node.attrs.handle) ??
              `@${node.attrs.handle}`;
            return { dom };
          },
        },
        handlePaste: (target, event) => {
          const text = event.clipboardData?.getData("text/plain") ?? "";
          const html = event.clipboardData?.getData("text/html") ?? "";
          if (text === "" || html.includes("data-pm-slice")) return false;
          const tr = pasteText(target.state, text, {
            origin: window.location.origin,
            projectKeys: latest.current.mentions.projectKeys,
          });
          if (tr === null) return false;
          target.dispatch(tr);
          return true;
        },
        handleKeyDown: (target, event) => {
          const open = menuRef.current;
          if (open === null) return false;
          const step = menuSteps[event.key];
          if (step !== undefined) {
            const active =
              (open.active + step + open.items.length) % open.items.length;
            setMenu({ ...open, active });
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            const item = open.items[open.active];
            if (item !== undefined) choose(target, item);
            return true;
          }
          if (event.key === "Escape") {
            target.dispatch(dismiss(target.state, open.trigger));
            return true;
          }
          return false;
        },
        handleDOMEvents: {
          blur: () => {
            setMenu(null);
            latest.current.onBlur?.();
            return false;
          },
        },
        dispatchTransaction: (tr) => {
          const state = editor.state.apply(tr);
          editor.updateState(state);
          if (tr.docChanged)
            latest.current.onChange?.(serializeMarkdown(state.doc));
          refreshMenu(editor);
        },
      },
    );
    view.current = editor;
    chooseRef.current = (item) => choose(editor, item);
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, []);

  return (
    <div
      ref={frame}
      data-invalid={invalid || undefined}
      className={
        variant === "field"
          ? "relative rounded-md border border-line bg-surface px-2.5 py-2 text-sm focus-within:border-focus data-invalid:border-danger"
          : "relative"
      }
    >
      <div ref={mount} />
      {menu === null ? null : (
        <div
          role="listbox"
          aria-label={menu.trigger.kind === "slash" ? "Commands" : "Mentions"}
          className="absolute z-50 grid max-h-72 min-w-56 overflow-y-auto rounded-lg border border-line bg-surface p-1 text-[13px] shadow-lg"
          style={{ top: menu.top, left: menu.left }}
        >
          {menu.items.map((item, index) => (
            <div
              key={item.key}
              role="option"
              aria-selected={index === menu.active}
              tabIndex={-1}
              className="cursor-pointer truncate rounded-md px-2 py-1.5 aria-selected:bg-hover"
              onMouseDown={(event) => {
                event.preventDefault();
                chooseRef.current(item);
              }}
            >
              {item.label}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
