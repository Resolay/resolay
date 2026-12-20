import type { ComponentProps } from "react";

const variants = {
  primary: "bg-primary text-primary-ink not-disabled:hover:opacity-90",
  secondary:
    "border border-line bg-surface text-ink not-disabled:hover:bg-hover",
  ghost:
    "text-ink-muted not-disabled:hover:bg-hover not-disabled:hover:text-ink",
};

export type ButtonVariant = keyof typeof variants;

export function buttonStyles(variant: ButtonVariant): string {
  return `control-target inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] font-medium transition-colors disabled:opacity-50 ${variants[variant]}`;
}

export function Button({
  variant = "secondary",
  className = "",
  type = "button",
  ...props
}: ComponentProps<"button"> & { variant?: ButtonVariant }) {
  return (
    <button
      type={type}
      className={`${buttonStyles(variant)} ${className}`}
      {...props}
    />
  );
}
