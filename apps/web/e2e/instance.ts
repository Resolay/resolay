export const serverUrl = new URL(
  `http://127.0.0.1:${process.env.RESOLAY_E2E_PORT ?? "4319"}`,
);

export const setupToken = "e2e-setup-token-0123456789";

export const secretKeyVariable = "RESOLAY_E2E_SECRET_KEY";

export const workspaceName = "Acme";

export const admin = {
  displayName: "Ada Admin",
  handle: "ada",
  email: "ada@example.test",
  password: "correct horse battery staple",
};
