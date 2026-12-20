import "prosemirror-view/style/prosemirror.css";
import { toggleMark } from "prosemirror-commands";
import type { MarkType, Node } from "prosemirror-model";
import {
  EditorState,
  Plugin,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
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
import { safeHref } from "../markdown/links.ts";
import { pasteText } from "../markdown/paste.ts";
import { marks, nodes } from "../markdown/schema.ts";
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

type SelectionBar = { top: number; left: number; active: string[] };
type LinkEditor = {
  from: number;
  to: number;
  value: string;
  error: string;
  top: number;
  left: number;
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
  const [bar, setBar] = useState<SelectionBar | null>(null);
  const [link, setLink] = useState<LinkEditor | null>(null);
  const openLinkRef = useRef<(editor: EditorView) => boolean>(() => false);
  const linkInput = useRef<HTMLInputElement>(null);
  const [menu, setMenuState] = useState<Menu | null>(null);
  const initial = useRef({
    defaultValue,
    label,
    submits: onSubmit !== undefined,
  });

  const linkOpen = link !== null;
  useEffect(() => {
    if (linkOpen) linkInput.current?.focus();
  }, [linkOpen]);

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
    const hideBarOnFocusOut = (event: FocusEvent) => {
      if (!positioned.contains(event.relatedTarget as globalThis.Node | null))
        setBar(null);
    };
    positioned.addEventListener("focusout", hideBarOnFocusOut);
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
    const containsCodeBlock = (state: EditorState) => {
      let found = false;
      state.doc.nodesBetween(
        state.selection.from,
        state.selection.to,
        (node) => {
          if (node.type === nodes.codeBlock) found = true;
        },
      );
      return found;
    };
    const refreshBar = (editor: EditorView) => {
      const { selection, doc } = editor.state;
      if (
        !editor.hasFocus() ||
        selection.empty ||
        menuRef.current !== null ||
        selection.$from.parent.type === nodes.codeBlock ||
        selection.$to.parent.type === nodes.codeBlock ||
        containsCodeBlock(editor.state)
      ) {
        setBar(null);
        return;
      }
      const start = editor.coordsAtPos(selection.from);
      const end = editor.coordsAtPos(selection.to);
      const box = positioned.getBoundingClientRect();
      const active = Object.entries({
        Bold: marks.strong,
        Italic: marks.em,
        Strikethrough: marks.strike,
        Code: marks.code,
      })
        .filter(([, mark]) => {
          let all = true;
          doc.nodesBetween(selection.from, selection.to, (node) => {
            if (node.isText && !mark.isInSet(node.marks)) all = false;
          });
          return all;
        })
        .map(([name]) => name);
      setBar({
        top: start.top >= 44 ? start.top - box.top - 40 : box.height + 4,
        left: Math.max(
          0,
          Math.min(
            (start.left + end.left) / 2 - box.left - 120,
            box.width - 320,
          ),
        ),
        active,
      });
    };
    const openLink = (editor: EditorView) => {
      const { selection, doc } = editor.state;
      if (
        selection.empty ||
        selection.$from.parent.type === nodes.codeBlock ||
        containsCodeBlock(editor.state) ||
        doc.rangeHasMark(selection.from, selection.to, marks.code)
      )
        return false;
      let from = selection.to;
      let to = selection.from;
      doc.nodesBetween(selection.from, selection.to, (node, pos) => {
        if (!node.isText) return;
        from = Math.min(from, Math.max(pos, selection.from));
        to = Math.max(to, Math.min(pos + node.nodeSize, selection.to));
      });
      if (from >= to) return false;
      const $start = doc.resolve(from);
      const existing =
        marks.link.isInSet($start.marks()) ??
        marks.link.isInSet($start.nodeAfter?.marks ?? []);
      if (existing) {
        const $from = $start;
        let index = $from.index();
        let start = $from.pos - $from.textOffset;
        while (
          index > 0 &&
          existing.isInSet($from.parent.child(index - 1).marks)
        ) {
          index--;
          start -= $from.parent.child(index).nodeSize;
        }
        let end = start;
        while (
          index < $from.parent.childCount &&
          existing.isInSet($from.parent.child(index).marks)
        ) {
          end += $from.parent.child(index).nodeSize;
          index++;
        }
        from = Math.min(from, start);
        to = Math.max(to, end);
      }
      const rect = editor.coordsAtPos(selection.from);
      const box = positioned.getBoundingClientRect();
      setBar(null);
      setLink({
        from,
        to,
        value: existing?.attrs.href ?? "",
        error: "",
        top: rect.bottom - box.top + 4,
        left: Math.max(0, Math.min(rect.left - box.left, box.width - 280)),
      });
      return true;
    };
    openLinkRef.current = openLink;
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
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === "k"
          )
            return openLink(target);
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
          focus: (target) => {
            refreshBar(target);
            return false;
          },
          blur: (_view, event) => {
            if (
              !positioned.contains(
                event.relatedTarget as globalThis.Node | null,
              )
            )
              setBar(null);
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
          refreshBar(editor);
        },
      },
    );
    view.current = editor;
    return () => {
      view.current = null;
      positioned.removeEventListener("focusout", hideBarOnFocusOut);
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
          ? "relative rounded-md border border-line bg-surface px-2.5 py-2 text-sm focus-within:border-focus data-invalid:border-danger"
          : "relative"
      }
    >
      <div ref={mount} />
      {bar !== null && link === null && menu === null ? (
        <div
          role="toolbar"
          aria-label="Formatting"
          className="absolute z-40 flex max-w-full rounded-md border border-line bg-surface p-1 text-sm shadow-lg"
          style={{ top: bar.top, left: bar.left }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
            const buttons = Array.from(
              event.currentTarget.querySelectorAll("button"),
            );
            const index = buttons.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            buttons[
              (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) %
                buttons.length
            ]?.focus();
            event.preventDefault();
          }}
        >
          {(
            [
              ["Bold", marks.strong],
              ["Italic", marks.em],
              ["Strikethrough", marks.strike],
              ["Code", marks.code],
            ] as [string, MarkType][]
          ).map(([name, mark]) => (
            <button
              key={name}
              type="button"
              aria-pressed={bar.active.includes(name)}
              className="rounded px-2 py-1 hover:bg-hover aria-pressed:bg-hover"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const editor = view.current;
                if (editor) {
                  toggleMark(mark)(editor.state, editor.dispatch);
                  editor.focus();
                }
              }}
            >
              {name}
            </button>
          ))}
          <button
            type="button"
            className="rounded px-2 py-1 hover:bg-hover"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              if (view.current) openLinkRef.current(view.current);
            }}
          >
            Link
          </button>
        </div>
      ) : null}
      {link === null ? null : (
        <form
          className="absolute z-50 w-72 max-w-full rounded-md border border-line bg-surface p-2 text-sm shadow-lg"
          style={{ top: link.top, left: link.left }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setLink(null);
              view.current?.focus();
            }
          }}
          onSubmit={(event) => {
            event.preventDefault();
            const editor = view.current;
            if (!editor) return;
            const input = link.value.trim();
            const url =
              input === ""
                ? ""
                : /^[a-z][a-z0-9+.-]*:/i.test(input)
                  ? input
                  : `https://${input}`;
            if (url !== "" && safeHref(url) === null) {
              setLink({
                ...link,
                error: "Enter a valid link using http, https, or mailto.",
              });
              return;
            }
            let tr = editor.state.tr.removeMark(link.from, link.to, marks.link);
            if (url !== "")
              tr = tr.addMark(
                link.from,
                link.to,
                marks.link.create({ href: url }),
              );
            tr = tr.setSelection(
              TextSelection.create(tr.doc, link.from, link.to),
            );
            editor.dispatch(tr);
            setLink(null);
            editor.focus();
          }}
        >
          <label className="grid gap-1">
            Link
            <input
              ref={linkInput}
              value={link.value}
              onChange={(event) =>
                setLink({ ...link, value: event.target.value, error: "" })
              }
              className="rounded border border-line bg-surface px-2 py-1"
            />
          </label>
          {link.error ? (
            <p role="alert" className="text-danger">
              {link.error}
            </p>
          ) : null}
          <div className="mt-2 flex gap-2">
            <button type="submit" className="rounded px-2 py-1 hover:bg-hover">
              Apply
            </button>
            <button
              type="button"
              className="rounded px-2 py-1 hover:bg-hover"
              onClick={() => {
                const editor = view.current;
                if (!editor) return;
                const tr = editor.state.tr.removeMark(
                  link.from,
                  link.to,
                  marks.link,
                );
                editor.dispatch(
                  tr.setSelection(
                    TextSelection.create(tr.doc, link.from, link.to),
                  ),
                );
                setLink(null);
                editor.focus();
              }}
            >
              Remove link
            </button>
          </div>
        </form>
      )}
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
