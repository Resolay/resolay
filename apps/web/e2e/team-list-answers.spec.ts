import { createProjectRoute, loginRoute } from "@resolay/schema";
import { admin, uniqueSuffix } from "./instance.ts";
import { newReader, workspace } from "./people.ts";
import { signIn } from "./sign-in.ts";
import { expect, type Page, test, type Worker } from "./test.ts";

const listPath = "/api/v1/projects?limit=200";
const expectedUser = "resolay-expected-user";
const savedAnswer = "resolay-saved-answer";

async function openTwoTabs(page: Page) {
  await page.goto("/sign-in");
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
  await signIn(page, admin);
  const person = await page.evaluate(async () => {
    const response = await fetch("/api/v1/me");
    return (await response.json()).id as string;
  });
  await page.goto("/appearance.js");
  const second = await page.context().newPage();
  await second.goto("/appearance.js");
  const [worker] = page.context().serviceWorkers();
  if (!worker) throw new Error("The tabs need the service worker");
  return { second, person, worker };
}

async function holdSavedList(worker: Worker) {
  await worker.evaluate((header) => {
    const reached = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    Object.assign(self, {
      teamListReached: reached.promise,
      releaseTeamList: held.resolve,
    });
    const read = Response.prototype.json;
    Response.prototype.json = async function () {
      if (this.headers.get(header) === "server") {
        Response.prototype.json = read;
        reached.resolve();
        await held.promise;
      }
      return read.call(this);
    };
  }, savedAnswer);
  return {
    reached: () => worker.evaluate("self.teamListReached"),
    release: () => worker.evaluate("self.releaseTeamList()"),
  };
}

function readList(page: Page, person: string) {
  return page.evaluate(
    async ({ listPath, expectedUser, savedAnswer, person }) => {
      const response = await fetch(listPath, {
        headers: { [expectedUser]: person },
      });
      const body = await response.json();
      return {
        status: response.status,
        saved: response.headers.get(savedAnswer),
        keys: body.data?.map(({ key }: { key: string }) => key) ?? [],
      };
    },
    { listPath, expectedUser, savedAnswer, person },
  );
}

function newTeam() {
  const key = `T${uniqueSuffix(8).toUpperCase()}`;
  return { key, name: `Garden ${key}`, visibility: "private" as const };
}

test("a current team list wins while a saved answer is still being read", async ({
  page,
  context,
}) => {
  const { api } = await workspace();
  const { second, person, worker } = await openTwoTabs(page);
  const team = newTeam();
  const before = await readList(page, person);
  expect(before.status).toBe(200);
  expect(before.keys).not.toContain(team.key);
  const saved = await holdSavedList(worker);
  const currentReached = Promise.withResolvers<void>();
  const currentReleased = Promise.withResolvers<void>();
  let reads = 0;
  await context.route(
    (url) => url.pathname + url.search === listPath,
    async (route) => {
      const read = ++reads;
      if (read === 1) {
        currentReached.resolve();
        await currentReleased.promise;
      } else if (read === 2) {
        return route.fulfill({ status: 503, json: {} });
      }
      return route.fallback();
    },
  );

  const current = readList(second, person);
  await currentReached.promise;
  const late = readList(page, person);
  await saved.reached();
  await api.request(createProjectRoute, { body: team });
  currentReleased.resolve();
  expect((await current).keys).toContain(team.key);
  await saved.release();
  expect((await late).keys).toContain(team.key);
});

test("a saved team list is discarded after the other tab signs in", async ({
  page,
  context,
}) => {
  const { api, project } = await workspace();
  const other = await newReader(api, project);
  const team = newTeam();
  await api.request(createProjectRoute, { body: team });
  const { second, person, worker } = await openTwoTabs(page);
  expect((await readList(page, person)).keys).toContain(team.key);
  const saved = await holdSavedList(worker);
  await context.route(
    (url) => url.pathname + url.search === listPath,
    (route) => route.fulfill({ status: 503, json: {} }),
    { times: 1 },
  );
  const late = readList(page, person);
  await saved.reached();
  const status = await second.evaluate(
    async ({ path, credentials }) => {
      const response = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(credentials),
      });
      return response.status;
    },
    { path: loginRoute.path, credentials: other.credentials },
  );
  expect(status).toBe(200);
  await saved.release();
  const answer = await late;
  expect(answer.keys).not.toContain(team.key);
  expect(answer.saved).toBeNull();
  const current = await readList(second, other.user.id);
  expect(current.status).toBe(200);
  expect(current.keys).not.toContain(team.key);
});
