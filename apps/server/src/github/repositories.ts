import { z } from "zod";
import type { RepositoryList } from "../db/github.ts";
import { failureOf, type GitHubAnswer, type GitHubClient } from "./client.ts";

const pageSize = 100;
const maxPages = 100;

const Installations = z.array(
  z.object({
    id: z.number().int(),
    account: z.object({ id: z.number().int(), login: z.string() }).nullable(),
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
  const failure = failureOf(answer);
  const parsed = schema.safeParse(Object(answer).body);
  if (!failure && parsed.success) return parsed.data;
  return { failure: failure ?? "refused" };
}

export async function readRepositoryList(
  github: GitHubClient,
  accountId: number,
  expired: () => boolean,
): Promise<RepositoryList | { failure: string }> {
  const installations = read(
    Installations,
    await github(
      { kind: "app" },
      { path: `/app/installations?per_page=${pageSize}` },
    ),
  );
  if ("failure" in installations) return installations;
  const found = installations.find(
    ({ account, suspended_at }) => !suspended_at && account?.id === accountId,
  );
  if (!found?.account) return { installation: null, repositories: [] };
  const installation = { id: found.id, account: found.account.login };
  const repositories = new Map<number, RepositoryList["repositories"][0]>();
  for (let page = 1; page <= maxPages; page += 1) {
    if (expired()) return { failure: "too slow" };
    const path = `/installation/repositories?per_page=${pageSize}&page=${page}`;
    const listed = read(
      RepositoryPage,
      await github({ kind: "list", installationId: found.id }, { path }),
    );
    if ("failure" in listed) return listed;
    for (const repository of listed.repositories) {
      repositories.set(repository.githubId, repository);
    }
    if (listed.repositories.length < pageSize) {
      return { installation, repositories: [...repositories.values()] };
    }
  }
  return { failure: "too large" };
}
