import { vi } from "vitest";

vi.mock("@node-rs/argon2", async (importOriginal) => {
  const argon2 = await importOriginal<typeof import("@node-rs/argon2")>();
  const hash: typeof argon2.hash = (password, options, abortSignal) =>
    argon2.hash(
      password,
      { ...options, memoryCost: 64, timeCost: 1 },
      abortSignal,
    );
  return { ...argon2, hash };
});
