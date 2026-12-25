export const expectedText = {
  denied: {
    "link-from-settings":
      "Sign in another way, then link this provider in Settings → Security & access. With no other way in, ask the server operator for break-glass access.",
    "password-only": "This account does not sign in through single sign-on.",
    "invite-required": "Ask an admin for an invite.",
  },
  refusedPassword: { status: 401, title: "Invalid email or password" },
  continueWith: (provider: string) => `Continue with ${provider}`,
  goToSecurityAndAccess: "Go to Security & access",
  securityAndAccessHeading: "Security & access",
  signInMethods: "Sign-in methods",
  password: "Password",
  link: (provider: string) => `Link ${provider}`,
  unlink: (provider: string) => `Unlink ${provider}`,
  linked: (provider: string) => `Linked ${provider}.`,
  signInLinkPreview: (email: string) =>
    `This link signs you in as ${email}. It works once.`,
  signInAs: (email: string) => `Sign in as ${email}`,
  unusableSignInLink: "This sign-in link does not work",
  unusableSignInLinkHelp:
    "It is unknown, already used, or expired. Ask the server operator for a new one.",
  passwordSignInSwitch: "Password sign-in",
  turnOffAndEndSessions: "Turn off and end sessions",
  loginMethods: "Login methods",
  signOut: "Sign out",
  membersTable: "Members",
  memberRole: "Member",
  emailField: "Email",
  passwordField: "Password",
  authenticationCodeField: "Authentication code",
  signInButton: "Sign in",
  homeHeading: "My tasks",
  breakGlassLinkIntro: (email: string) =>
    `Sign-in link for ${email}, valid for 5 minutes and usable once:`,
} as const;

const versionLine =
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function instanceVersionOf(output: string): string {
  const first = output.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return versionLine.test(first) ? first : "not recorded";
}

const restartCounts = /^\d+(?:\s+\d+)*$/;

export function restartCountOf(output: string): string | null {
  const trimmed = output.trim();
  return restartCounts.test(trimmed) ? trimmed.split(/\s+/).join(" ") : null;
}

export type BreakGlassOutput =
  | { ok: true; link: string; token: string }
  | { ok: false; problem: string };

export function breakGlassOutputOf(
  output: string,
  email: string,
  resolayUrl: URL,
): BreakGlassOutput {
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  const intro = expectedText.breakGlassLinkIntro(email);
  if (!lines.includes(intro)) {
    return {
      ok: false,
      problem: `The break-glass command printed no line "${intro}"`,
    };
  }
  const linkStart = `${resolayUrl.origin}/sign-in/link#token=`;
  for (const line of lines) {
    if (!line.startsWith(linkStart)) continue;
    const token = line.slice(linkStart.length);
    if (/^[A-Za-z0-9_-]+$/.test(token)) return { ok: true, link: line, token };
  }
  return {
    ok: false,
    problem: `The break-glass command printed no ${linkStart}… line`,
  };
}
