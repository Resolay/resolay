export const refreshTokenLifetimeDays = 25;
const refreshRetryMinutes = 30;

export type PresentedRefresh = {
  clientId: string;
  expiresAt: Date;
  usedAt: Date | null;
  personActive: boolean;
  successor: { hash: Buffer; usedAt: Date | null } | null;
};

export type RefreshTransition =
  | { kind: "refuse" }
  | { kind: "rotate" }
  | { kind: "replace-successor"; successor: Buffer }
  | { kind: "end-grant" };

export function refreshTransition(
  presented: PresentedRefresh | null,
  clientId: string,
  at: Date,
): RefreshTransition {
  if (
    presented === null ||
    presented.clientId !== clientId ||
    presented.expiresAt <= at ||
    !presented.personActive
  ) {
    return { kind: "refuse" };
  }
  if (presented.usedAt === null) return { kind: "rotate" };
  const retryEndsAt = presented.usedAt.getTime() + refreshRetryMinutes * 60_000;
  const { successor } = presented;
  if (at.getTime() <= retryEndsAt && successor && successor.usedAt === null) {
    return { kind: "replace-successor", successor: successor.hash };
  }
  return { kind: "end-grant" };
}
