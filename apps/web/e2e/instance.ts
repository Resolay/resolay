export const serverUrl = new URL(
  `http://127.0.0.1:${process.env.RESOLAY_E2E_PORT ?? "4319"}`,
);

export const setupToken = "e2e-setup-token-0123456789";

export const secretKey = "Ti7saINoZoXq3n8s1la4twaEqNVqu3D+VbVK5fnZIsA=";

export const workspaceName = "Acme";

export const admin = {
  displayName: "Ada Admin",
  handle: "ada",
  email: "ada@example.test",
  password: "correct horse battery staple",
};
