import "prosemirror-view/style/prosemirror.css";
import type { MarkType, Node } from "prosemirror-model";
import {
  type Command,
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
  type CSSProperties,
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  editingPlugins,
  isSelectionMarked,
  toggleSelectionMark,
} from "../markdown/editing.ts";
import {
  parseMarkdown,
  serializeMarkdown,
  textLinksAgain,
} from "../markdown/format.ts";
import {
  linkSelection,
  linkTransaction,
  supportsLinkSelection,
} from "../markdown/link-selection.ts";
import { linkDestination, safeHref } from "../markdown/links.ts";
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
import { type TableContext, tableContext } from "../markdown/table.ts";
import { sessionEnded } from "../session-tabs.ts";
import { composing } from "../shell-keys.ts";
import type { MarkdownEditorProps } from "./markdown.tsx";
import {
  Menu as Dropdown,
  MenuItem as DropdownItem,
  MenuContent,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from "./menu.tsx";

export { TaskDescription } from "../screens/task-description.tsx";

type SelectionBar = { top: number; left: number; active: string[] };
type TableControl = TableContext & { top: number; left: number };
type LinkEditor = {
  from: number;
  to: number;
  value: string;
  original: string;
  title: string | null;
  doc: Node;
  error: string;
  locked: boolean;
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
  place: CSSProperties;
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
  box.setAttribute("aria-label", "Done");
  const area = document.createElement("label");
  area.contentEditable = "false";
  area.append(box);
  const content = document.createElement("div");
  const show = () => {
    box.checked = node.attrs.checked;
    dom.dataset.checked = String(node.attrs.checked);
  };
  show();
  area.addEventListener("mousedown", (event) => event.preventDefault());
  box.addEventListener("click", () => {
    const pos = getPos();
    if (pos === undefined) return;
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, {
        checked: !node.attrs.checked,
      }),
    );
    show();
  });
  dom.append(area, content);
  return {
    dom,
    contentDOM: content,
    update: (next) => {
      if (next.type !== node.type || next.attrs.checked === null) return false;
      node = next;
      show();
      return true;
    },
    stopEvent: (event) => event.target === area || event.target === box,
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
  readOnly = false,
  onChange,
  onBlur,
  onSubmit,
  taskEnter = false,
  focusOnMount = false,
  footer,
  ref,
}: MarkdownEditorProps) {
  const frame = useRef<HTMLDivElement>(null);
  const editorScope = useRef<HTMLDivElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const latest = useRef({ mentions, placeholder, onChange, onBlur, onSubmit });
  const menuRef = useRef<Menu | null>(null);
  const refreshMentions = useRef<(() => void) | null>(null);
  const [bar, setBar] = useState<SelectionBar | null>(null);
  const [tableControl, setTableControl] = useState<TableControl | null>(null);
  const tableMenuOpen = useRef(false);
  const afterTableMenu = useRef<(() => void) | null>(null);
  const [link, setLink] = useState<LinkEditor | null>(null);
  const [pasteNotice, setPasteNotice] = useState("");
  const openLinkRef = useRef<(editor: EditorView) => boolean>(() => false);
  const linkInput = useRef<HTMLInputElement>(null);
  const linkErrorId = useId();
  const suggestions = useRef<HTMLDivElement>(null);
  const [menu, setMenuState] = useState<Menu | null>(null);
  const fieldFocus = footer
    ? "static! focus-visible:outline-none focus-visible:after:pointer-events-none focus-visible:after:absolute focus-visible:after:-inset-px focus-visible:after:rounded-md focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-focus"
    : "outline-offset-3";
  const initial = useRef({
    defaultValue,
    label,
    submits: onSubmit !== undefined,
    taskEnter,
    focusOnMount,
    className:
      variant === "field"
        ? `markdown md-editor min-h-20 rounded-md px-2.5 py-2 ${fieldFocus}`
        : "markdown md-editor",
  });

  const linkOpen = link !== null;
  useEffect(() => {
    if (linkOpen) linkInput.current?.focus();
  }, [linkOpen]);

  useLayoutEffect(() => {
    const changed = latest.current.mentions.tasks !== mentions.tasks;
    latest.current = { mentions, placeholder, onChange, onBlur, onSubmit };
    if (changed) refreshMentions.current?.();
  });

  useImperativeHandle(ref, () => ({
    hasFocus: () =>
      tableMenuOpen.current ||
      (editorScope.current?.contains(document.activeElement) ?? false),
    focus: () => {
      view.current?.focus();
      view.current?.dom.scrollIntoView({ block: "center" });
    },
    normalize: (markdown) => serializeMarkdown(parseMarkdown(markdown)),
    setMarkdown: (markdown) => {
      const current = view.current;
      if (current === null) return;
      setLink(null);
      setBar(null);
      tableMenuOpen.current = false;
      setTableControl(null);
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
    const scope = editorScope.current;
    if (element === null || positioned === null || scope === null) return;
    const dismissPopupsOnFocusOut = (event: FocusEvent) => {
      if (
        !sessionEnded() &&
        !tableMenuOpen.current &&
        !scope.contains(event.relatedTarget as globalThis.Node | null) &&
        !scope.contains(document.activeElement)
      ) {
        setBar(null);
        setLink(null);
        setTableControl(null);
      }
    };
    scope.addEventListener("focusout", dismissPopupsOnFocusOut);
    const setMenu = (next: Menu | null) => {
      menuRef.current = next;
      setMenuState(next);
    };
    const itemsFor = (trigger: Trigger, state: EditorState): MenuItem[] => {
      if (trigger.kind === "slash") {
        return slashMatches(trigger.query, state).map((item) => ({
          key: item.label,
          label: item.label,
          run: (next) => applySlash(next, trigger, item),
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
    let mentionFrom: number | undefined;
    const refreshMenu = (editor: EditorView, typed = false) => {
      if (!editor.editable) return setMenu(null);
      const trigger = editor.hasFocus() ? triggerAt(editor.state) : null;
      const from = trigger?.kind === "mention" ? trigger.from : undefined;
      if (typed && from !== undefined && from !== mentionFrom)
        latest.current.mentions.requestTasks?.();
      mentionFrom = from;
      const items = trigger === null ? [] : itemsFor(trigger, editor.state);
      const screen = window.visualViewport;
      if (trigger === null || screen === null || items.length === 0) {
        setMenu(null);
        return;
      }
      const caret = editor.coordsAtPos(trigger.from);
      const left = Math.min(caret.left, screen.offsetLeft + screen.width - 228);
      const end = screen.offsetTop + screen.height;
      const above = Math.min(caret.top, end) - screen.offsetTop - 8;
      const below = end - Math.max(caret.bottom, screen.offsetTop) - 8;
      const previous = menuRef.current;
      setMenu({
        trigger,
        items,
        active:
          previous?.trigger.from === trigger.from
            ? Math.min(previous.active, items.length - 1)
            : 0,
        place: {
          left: Math.max(screen.offsetLeft + 4, left),
          ...(below >= Math.min(288, above)
            ? { top: end - below - 4, maxHeight: Math.min(288, below) }
            : {
                top: screen.offsetTop + above + 4,
                translate: "0 -100%",
                maxHeight: Math.min(288, above),
              }),
        },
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
    const refreshTable = (editor: EditorView) => {
      const context =
        editor.editable &&
        (editor.hasFocus() ||
          tableMenuOpen.current ||
          scope.contains(document.activeElement))
          ? tableContext(editor.state)
          : null;
      const dom = context ? editor.nodeDOM(context.tablePos) : null;
      if (!context || !(dom instanceof HTMLElement)) {
        setTableControl(null);
        return;
      }
      const rect = dom.getBoundingClientRect();
      const box = positioned.getBoundingClientRect();
      const top =
        rect.top >= 40
          ? rect.top - 36
          : Math.min(window.innerHeight - 36, rect.bottom + 4);
      setTableControl({
        ...context,
        top: Math.max(4, top) - box.top,
        left:
          Math.max(4, Math.min(window.innerWidth - 36, rect.right - 32)) -
          box.left,
      });
    };
    const refreshBar = (editor: EditorView) => {
      const { selection, doc } = editor.state;
      if (
        !editor.hasFocus() ||
        !supportsLinkSelection(selection) ||
        menuRef.current !== null ||
        selection.$from.parent.type === nodes.codeBlock ||
        selection.$to.parent.type === nodes.codeBlock ||
        containsCodeBlock(editor.state)
      ) {
        setBar(null);
        return;
      }
      let hasText = false;
      doc.nodesBetween(selection.from, selection.to, (node) => {
        if (node.isText) hasText = true;
      });
      if (!hasText) {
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
        .filter(([, mark]) => isSelectionMarked(editor.state, mark))
        .map(([name]) => name);
      const visibleTop = Math.max(0, Math.min(window.innerHeight, start.top));
      const visibleBottom = Math.max(
        0,
        Math.min(window.innerHeight, end.bottom),
      );
      const top = visibleTop >= 44 ? visibleTop - 40 : visibleBottom + 4;
      setBar({
        top: Math.max(4, Math.min(window.innerHeight - 44, top)) - box.top,
        left:
          Math.max(4, Math.min(window.innerWidth - 324, start.left)) - box.left,
        active,
      });
    };
    const openLink = (editor: EditorView) => {
      const { selection, doc } = editor.state;
      if (
        !supportsLinkSelection(selection) ||
        selection.$from.parent.type === nodes.codeBlock ||
        containsCodeBlock(editor.state) ||
        doc.rangeHasMark(selection.from, selection.to, marks.code)
      )
        return false;
      const range = linkSelection(doc, selection.from, selection.to);
      if (range === null) return false;
      const { from, to, existing } = range;
      const rect = editor.coordsAtPos(selection.from);
      const box = positioned.getBoundingClientRect();
      setBar(null);
      setLink({
        from,
        to,
        value: existing?.attrs.href ?? "",
        original: existing?.attrs.href ?? "",
        title: existing?.attrs.title ?? null,
        doc,
        error: "",
        locked: textLinksAgain(doc.textBetween(from, to, " ")),
        top:
          Math.max(
            4,
            Math.min(
              window.innerHeight - 180,
              rect.top >= 180 ? rect.top - 176 : rect.bottom + 4,
            ),
          ) - box.top,
        left:
          Math.max(4, Math.min(window.innerWidth - 292, rect.left)) - box.left,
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
              initial.current.taskEnter,
            ),
            dismissedTriggers,
            placeholderPlugin(() => latest.current.placeholder),
          ],
        }),
        attributes: {
          ...initial.current.label,
          role: "textbox",
          tabindex: "0",
          "aria-multiline": "true",
          class: initial.current.className,
        },
        nodeViews: {
          list_item: checklistItem,
          mention: (node) => {
            const dom = document.createElement("span");
            dom.className = "md-mention";
            dom.dir = "auto";
            dom.dataset.mention = node.attrs.handle;
            dom.textContent =
              latest.current.mentions.personName(node.attrs.handle) ??
              `@${node.attrs.handle}`;
            return { dom };
          },
        },
        handlePaste: (target, event) => {
          const domSelection = window.getSelection();
          if (
            target.state.selection instanceof TextSelection &&
            domSelection?.anchorNode &&
            domSelection.focusNode &&
            target.dom.contains(domSelection.anchorNode) &&
            target.dom.contains(domSelection.focusNode)
          ) {
            try {
              const next = TextSelection.between(
                target.state.doc.resolve(
                  target.posAtDOM(
                    domSelection.anchorNode,
                    domSelection.anchorOffset,
                  ),
                ),
                target.state.doc.resolve(
                  target.posAtDOM(
                    domSelection.focusNode,
                    domSelection.focusOffset,
                  ),
                ),
              );
              if (!next.eq(target.state.selection))
                target.dispatch(target.state.tr.setSelection(next));
            } catch {}
          }
          const clipboard = event.clipboardData;
          const text = clipboard?.getData("text/plain") ?? "";
          const html = clipboard?.getData("text/html") ?? "";
          setPasteNotice("");
          if (html.includes("data-pm-slice")) return false;
          const tr = pasteText(
            target.state,
            text,
            {
              origin: window.location.origin,
              projectKeys: latest.current.mentions.projectKeys,
            },
            html,
          );
          if (tr !== null) {
            target.dispatch(tr);
            return true;
          }
          if (
            !text &&
            (clipboard?.types.includes("Files") || /<img[\s>]/i.test(html))
          ) {
            setPasteNotice("This editor cannot paste images or files.");
            return true;
          }
          return false;
        },
        handleKeyDown: (target, event) => {
          if (event.altKey && event.key === "F10") {
            const control =
              scope.querySelector<HTMLElement>('[role="toolbar"] button') ??
              scope.querySelector<HTMLElement>("[data-table-options]");
            if (control) {
              control.focus();
              event.preventDefault();
              return true;
            }
          }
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
            refreshTable(target);
            return false;
          },
          blur: (_view, event) => {
            if (
              !tableMenuOpen.current &&
              !scope.contains(event.relatedTarget as globalThis.Node | null)
            ) {
              setBar(null);
              setTableControl(null);
            }
            setMenu(null);
            latest.current.onBlur?.();
            return false;
          },
        },
        dispatchTransaction: (tr) => {
          if (tr.docChanged && !editor.editable) return;
          const state = editor.state.apply(tr);
          editor.updateState(state);
          if (tr.docChanged) {
            setLink(null);
            setBar(null);
            setPasteNotice("");
            latest.current.onChange?.(serializeMarkdown(state.doc));
          }
          refreshMenu(editor, tr.docChanged);
          refreshBar(editor);
          refreshTable(editor);
        },
      },
    );
    view.current = editor;
    refreshMentions.current = () => {
      if (mentionFrom !== undefined) refreshMenu(editor);
    };
    if (initial.current.focusOnMount) {
      editor.focus();
      editor.dom.scrollIntoView({ block: "nearest" });
    }
    const followCaret = () => {
      if (menuRef.current !== null) refreshMenu(editor);
      if (scope.querySelector("[data-table-options]")) refreshTable(editor);
    };
    window.addEventListener("scroll", followCaret, true);
    window.addEventListener("resize", followCaret);
    window.visualViewport?.addEventListener("resize", followCaret);
    window.visualViewport?.addEventListener("scroll", followCaret);
    return () => {
      refreshMentions.current = null;
      view.current = null;
      window.removeEventListener("scroll", followCaret, true);
      window.removeEventListener("resize", followCaret);
      window.visualViewport?.removeEventListener("resize", followCaret);
      window.visualViewport?.removeEventListener("scroll", followCaret);
      scope.removeEventListener("focusout", dismissPopupsOnFocusOut);
      editor.destroy();
    };
  }, []);

  useEffect(() => {
    view.current?.setProps({ editable: () => !readOnly });
    if (readOnly) view.current?.dispatch(view.current.state.tr);
  }, [readOnly]);

  useEffect(() => {
    if (!linkOpen) return;
    const dismissLink = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        !editorScope.current?.contains(document.activeElement)
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setLink(null);
      view.current?.focus();
    };
    window.addEventListener("keydown", dismissLink, true);
    return () => window.removeEventListener("keydown", dismissLink, true);
  }, [linkOpen]);

  useEffect(() => {
    const dismissToolbar = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        !editorScope.current
          ?.querySelector('[role="toolbar"]')
          ?.contains(document.activeElement)
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      view.current?.focus();
    };
    window.addEventListener("keydown", dismissToolbar, true);
    return () => window.removeEventListener("keydown", dismissToolbar, true);
  }, []);

  useLayoutEffect(() => {
    const root = frame.current;
    const popup = root?.querySelector<HTMLElement>(
      link ? "fieldset" : bar ? '[role="toolbar"]' : "[data-no-popup]",
    );
    if (!root || !popup) return;
    let left = 0,
      top = 0,
      right = window.innerWidth,
      bottom = window.innerHeight;
    for (
      let parent = root.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent);
      if (
        /(auto|scroll|hidden|clip)/.test(
          `${style.overflow} ${style.overflowX} ${style.overflowY}`,
        )
      ) {
        const rect = parent.getBoundingClientRect();
        left = Math.max(left, rect.left);
        top = Math.max(top, rect.top);
        right = Math.min(right, rect.right);
        bottom = Math.min(bottom, rect.bottom);
      }
    }
    const rect = popup.getBoundingClientRect();
    const x = Math.max(left + 4, Math.min(rect.left, right - rect.width - 4));
    const y = Math.max(top + 4, Math.min(rect.top, bottom - rect.height - 4));
    popup.style.left = `${popup.offsetLeft + x - rect.left}px`;
    popup.style.top = `${popup.offsetTop + y - rect.top}px`;
  }, [bar, link]);

  const active = menu?.active;
  useLayoutEffect(() => {
    if (active === undefined) return;
    suggestions.current?.showPopover();
    suggestions.current?.children[active]?.scrollIntoView({ block: "nearest" });
  }, [active]);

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

  const applyLink = () => {
    if (!link) return;
    const editor = view.current;
    if (!editor || editor.state.doc !== link.doc) {
      setLink(null);
      return;
    }
    const input = link.value.trim();
    const url =
      input === ""
        ? ""
        : input === link.original ||
            /^[a-z][a-z0-9+.-]*:/i.test(input) ||
            /^[/#?]/.test(input)
          ? input
          : `https://${input}`;
    if (url === "" && link.locked) {
      setLink({
        ...link,
        error: "Text that is a web address always stays a link.",
      });
      return;
    }
    const href = linkDestination(url, link.original);
    if (href !== "" && safeHref(href) === null) {
      setLink({
        ...link,
        error: "Enter a valid link using http, https, or mailto.",
      });
      return;
    }
    const tr = linkTransaction(editor.state, link, href, link.title);
    if (tr) editor.dispatch(tr);
    setLink(null);
    editor.focus();
  };

  const runTableCommand = (command: Command) => {
    afterTableMenu.current = () => {
      const current = view.current;
      if (!current) return;
      command(current.state, (tr) => current.dispatch(tr));
      current.focus();
    };
  };

  const editor = (
    <div ref={editorScope}>
      <div ref={mount} />
      {!readOnly && tableControl !== null && link === null ? (
        <Dropdown
          onOpenChange={(open) => {
            tableMenuOpen.current = open;
          }}
        >
          <MenuTrigger
            aria-label="Table options"
            data-table-options
            onMouseDown={(event) => event.preventDefault()}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                view.current?.focus();
              }
            }}
            className="absolute z-40 grid size-8 place-items-center rounded-md border border-line bg-surface text-base text-ink-muted shadow-sm hover:bg-hover hover:text-ink"
            style={{ top: tableControl.top, left: tableControl.left }}
          >
            <span aria-hidden>⋯</span>
          </MenuTrigger>
          <MenuContent
            align="end"
            onCloseAutoFocus={(event) => {
              if (afterTableMenu.current) {
                event.preventDefault();
                afterTableMenu.current();
                afterTableMenu.current = null;
              } else if (
                document.activeElement !== document.body &&
                !editorScope.current?.contains(document.activeElement)
              ) {
                setTableControl(null);
              }
            }}
          >
            {(["add", "align", "delete"] as const).map((group) => (
              <Fragment key={group}>
                {group !== "add" && <MenuSeparator />}
                {group === "align" && <MenuLabel>Align column</MenuLabel>}
                {tableControl.actions
                  .filter((action) => action.group === group)
                  .map((action) => (
                    <DropdownItem
                      key={action.label}
                      current={
                        action.align !== undefined &&
                        tableControl.align === action.align
                      }
                      className={
                        action.label === "Delete table" ? "text-danger" : ""
                      }
                      onSelect={() => runTableCommand(action.command)}
                    >
                      {action.label}
                    </DropdownItem>
                  ))}
              </Fragment>
            ))}
          </MenuContent>
        </Dropdown>
      ) : null}
      {!readOnly && bar !== null && link === null && menu === null ? (
        <div
          role="toolbar"
          aria-label="Formatting"
          className="absolute z-40 flex max-w-full rounded-md border border-line bg-surface p-1 text-sm shadow-lg"
          style={{ top: bar.top, left: bar.left }}
          onKeyDown={(event) => {
            if (
              (event.ctrlKey || event.metaKey) &&
              !event.altKey &&
              !event.shiftKey &&
              event.key.toLowerCase() === "k"
            ) {
              event.preventDefault();
              event.stopPropagation();
              const editor = view.current;
              if (editor) {
                editor.focus();
                openLinkRef.current(editor);
              }
              return;
            }
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              view.current?.focus();
              return;
            }
            if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key))
              return;
            const buttons = Array.from(
              event.currentTarget.querySelectorAll("button"),
            );
            const index = buttons.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? buttons.length - 1
                  : (index +
                      (event.key === "ArrowRight" ? 1 : -1) +
                      buttons.length) %
                    buttons.length;
            buttons.forEach((button, i) => {
              button.tabIndex = i === next ? 0 : -1;
            });
            buttons[next]?.focus();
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
              tabIndex={name === "Bold" ? 0 : -1}
              aria-pressed={bar.active.includes(name)}
              className="rounded px-2 py-1 hover:bg-hover aria-pressed:bg-hover"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                const editor = view.current;
                if (editor) {
                  editor.dispatch(
                    toggleSelectionMark(
                      editor.state,
                      mark,
                      bar.active.includes(name),
                    ),
                  );
                  editor.focus();
                }
              }}
            >
              {name}
            </button>
          ))}
          <button
            type="button"
            tabIndex={-1}
            className="rounded px-2 py-1 hover:bg-hover"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              view.current?.focus();
              if (view.current) openLinkRef.current(view.current);
            }}
          >
            Link
          </button>
        </div>
      ) : null}
      {link === null ? null : (
        <fieldset
          data-link-popover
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
          onKeyDownCapture={(event) => {
            if (
              event.key !== "Enter" ||
              composing(event.nativeEvent) ||
              event.target !== linkInput.current
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            applyLink();
          }}
        >
          <label className="grid gap-1">
            Link
            <input
              ref={linkInput}
              aria-invalid={link.error ? true : undefined}
              aria-describedby={link.error ? linkErrorId : undefined}
              value={link.value}
              onChange={(event) =>
                setLink({ ...link, value: event.target.value, error: "" })
              }
              className="rounded border border-line bg-surface px-2 py-1"
            />
          </label>
          {link.error ? (
            <p id={linkErrorId} role="alert" className="text-danger">
              {link.error}
            </p>
          ) : null}
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={applyLink}
              className="rounded px-2 py-1 hover:bg-hover"
            >
              Apply
            </button>
            {!link.locked && (
              <button
                type="button"
                className="rounded px-2 py-1 hover:bg-hover"
                onClick={() => {
                  const editor = view.current;
                  if (!editor || editor.state.doc !== link.doc) {
                    setLink(null);
                    return;
                  }
                  const tr = linkTransaction(editor.state, link, "", null);
                  if (tr) editor.dispatch(tr);
                  setLink(null);
                  editor.focus();
                }}
              >
                Remove link
              </button>
            )}
          </div>
        </fieldset>
      )}
      {menu === null ? null : (
        <div
          ref={suggestions}
          popover="manual"
          role="listbox"
          aria-label={menu.trigger.kind === "slash" ? "Commands" : "Mentions"}
          className="inset-auto grid min-w-56 overflow-y-auto rounded-lg border border-line bg-surface p-1 text-[13px] text-ink shadow-lg"
          style={menu.place}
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
      {editor}
      <div
        aria-live="polite"
        className={pasteNotice ? "px-2 text-sm text-danger" : "sr-only"}
      >
        {pasteNotice}
      </div>
      {footer}
    </div>
  );
}
