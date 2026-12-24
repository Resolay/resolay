import type { ReactNode, Ref } from "react";
import { rows } from "./section.tsx";

const cell = "px-3 py-1.5 font-normal";

const wraps = {
  atSpaces: "",
  anywhere: "[overflow-wrap:anywhere]",
};

export function KeyTable({
  columns,
  actions = true,
  bodyRef,
  children,
}: {
  columns: readonly string[];
  actions?: boolean;
  bodyRef?: Ref<HTMLTableSectionElement>;
  children: ReactNode;
}) {
  return (
    <div className={`${rows} @container overflow-x-auto`}>
      <table role="table" className="key-table w-full text-left text-[13px]">
        <thead role="rowgroup" className="text-xs text-ink-muted">
          <tr role="row" className="border-line border-b">
            {columns.map((column) => (
              <th key={column} role="columnheader" scope="col" className={cell}>
                {column}
              </th>
            ))}
            {actions && (
              <th role="columnheader" scope="col" className={cell}>
                <span className="sr-only">Actions</span>
              </th>
            )}
          </tr>
        </thead>
        <tbody ref={bodyRef} role="rowgroup">
          {children}
        </tbody>
      </table>
    </div>
  );
}

export function KeyRow({ children }: { children: ReactNode }) {
  return (
    <tr role="row" className="border-line border-b last:border-b-0">
      {children}
    </tr>
  );
}

export function KeyCell({
  column,
  wrap = "atSpaces",
  className = "",
  children,
}: {
  column: string;
  wrap?: keyof typeof wraps;
  className?: string;
  children: ReactNode;
}) {
  return (
    <td
      role="cell"
      data-label={column}
      className={`${cell} ${wraps[wrap]} ${className}`}
    >
      {children}
    </td>
  );
}

export function KeyActionCell({ children }: { children: ReactNode }) {
  return (
    <td role="cell" className={`${cell} text-right`}>
      {children}
    </td>
  );
}
