import "prosemirror-view/style/prosemirror.css";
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
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { editingPlugins } from "../markdown/editing.ts";
import { parseMarkdown, serializeMarkdown } from "../markdown/format.ts";
import { pasteText } from "../markdown/paste.ts";
import {
  applyMention,
  applySlash,
  dismiss,
  dismissedTriggers,
  mentionMatches,
  slashMatches,
  type Trigger,
  triggerAt,
} from "../markdown/suggest.ts";
import type { MarkdownEditorProps } from "./markdown.tsx";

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

function choose(editor: EditorView, item: MenuItem) {
  const tr = item.run(editor.state);
  if (tr !== null) editor.dispatch(tr.scrollIntoView());
  editor.focus();
}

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
  const latest = useRef({ mentions, placeholder, onChange, onBlur, onSubmit });
  const menuRef = useRef<Menu | null>(null);
  const [menu, setMenuState] = useState<Menu | null>(null);
  const initial = useRef({
    defaultValue,
    label,
    variant,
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
              <span className="text-ink-muted">@{option.handle}</span>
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
          class:
            initial.current.variant === "field"
              ? "markdown md-editor min-h-20 rounded-md px-2.5 py-2 outline-offset-3"
              : "markdown md-editor",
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
          const modified =
            event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
          if (open === null || modified) return false;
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
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, []);

  const suggesting = menu !== null;
  useEffect(() => {
    if (!suggesting) return;
    function dismissBeforeAnyDialog(event: KeyboardEvent) {
      const editor = view.current;
      const open = menuRef.current;
      if (
        event.key !== "Escape" ||
        editor === null ||
        open === null ||
        !editor.hasFocus()
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      editor.dispatch(dismiss(editor.state, open.trigger));
    }
    window.addEventListener("keydown", dismissBeforeAnyDialog, {
      capture: true,
    });
    return () =>
      window.removeEventListener("keydown", dismissBeforeAnyDialog, {
        capture: true,
      });
  }, [suggesting]);

  return (
    <div
      ref={frame}
      data-invalid={invalid || undefined}
      className={
        variant === "field"
          ? "relative rounded-md border border-field-boundary bg-surface text-sm focus-within:border-focus data-invalid:border-danger"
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
                if (view.current !== null) choose(view.current, item);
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
