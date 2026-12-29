import type { PropsWithChildren } from "react";

export const titleInputStyle =
  "resize-none overflow-hidden rounded-md outline-offset-2 hover:bg-hover focus:bg-hover";

type TitleProps = PropsWithChildren<{ title: string }>;

export function TitleHeading({ title, children }: TitleProps) {
  return (
    <h1
      data-title={`${title} `}
      className="grid min-w-0 flex-1 text-xl font-semibold tracking-tight wrap-anywhere *:[grid-area:1/1] after:invisible after:whitespace-pre-wrap after:content-[attr(data-title)] after:[grid-area:1/1]"
    >
      {children}
    </h1>
  );
}
