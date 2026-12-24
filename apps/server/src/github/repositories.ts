import { z } from "zod";
import type { RepositoryList } from "../db/github.ts";
import type { GitHubAnswer, GitHubClient } from "./client.ts";

const pageSize = 100;

const Installations = z.array(
  z.object({
    id: z.number().int(),
    account: z.object({ login: z.string() }),
    suspended_at: z.string().nullish(),
  }),
);

const RepositoryPage = z.object({
  repositories: z.array(
    z
      .object({
        id: z.number().int(),
        name: z.string(),
        private: z.boolean(),
        owner: z.object({ login: z.string() }),
      })
      .transform(({ id, name, private: hidden, owner }) => ({
        githubId: id,
        owner: owner.login.toLowerCase(),
        name: name.toLowerCase(),
        private: hidden,
      })),
  ),
});

function read<Schema extends z.ZodType>(schema: Schema, answer: GitHubAnswer) {
  const ok = answer.kind === "answered" && answer.status === 200;
  return schema.safeParse(ok ? answer.body : null).data ?? null;
}

export async function readRepositoryList(
  github: GitHubClient,
  account: string,
): Promise<RepositoryList | null> {
  const installations = read(
    Installations,
    await github(
      { kind: "app" },
      { path: `/app/installations?per_page=${pageSize}` },
    ),
  );
  if (!installations) return null;
  const installation = installations.find(
    ({ account: { login }, suspended_at }) =>
      !suspended_at && login.toLowerCase() === account.toLowerCase(),
  );
  if (!installation) return { installationId: null, repositories: [] };
  const installationId = installation.id;
  const found = new Map<number, RepositoryList["repositories"][number]>();
  for (let page = 1; ; page += 1) {
    const path = `/installation/repositories?per_page=${pageSize}&page=${page}`;
    const listed = read(
      RepositoryPage,
      await github({ kind: "list", installationId }, { path }),
    );
    if (!listed) return null;
    for (const repository of listed.repositories) {
      found.set(repository.githubId, repository);
    }
    if (listed.repositories.length < pageSize) {
      return { installationId, repositories: [...found.values()] };
    }
  }
}
