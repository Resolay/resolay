import type { OAuthAccess } from "@resolay/schema";

export const accessChoices: Record<
  OAuthAccess,
  { label: string; hint: string }
> = {
  full: {
    label: "Full access",
    hint: "Read what your account can see; create and update tasks and task labels; create, edit, and delete comments; and mark notifications.",
  },
  read: {
    label: "Read only",
    hint: "Read what your account can see, and change nothing.",
  },
};
