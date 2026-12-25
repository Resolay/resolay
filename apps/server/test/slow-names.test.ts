import { Resolver } from "node:dns/promises";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { database } from "../src/db/client.ts";
import { fanOut, startDue } from "../src/events/dispatcher.ts";
import { parseEgressAllow, personAsking } from "../src/events/egress.ts";
import { urlAllowed } from "../src/http/routes/webhooks.ts";
import {
  appFor,
  type Credentials,
  dispatcherFor,
  type Sent,
  send,
} from "./client.ts";
import { fakeDeadlines, holdDnsLookups } from "./dns.ts";
import {
  addAgentCreatedBy,
  addUser,
  agentToken,
  createProject,
  setMember,
} from "./fixtures.ts";
import { deviceOf, pushWorkspace, subscribe } from "./push-fixtures.ts";
import { startReceiver } from "./receiver.ts";

vi.hoisted(() => {
  process.env.UV_THREADPOOL_SIZE = "8";
});

const testNames = parseEgressAllow("*.example.test");

async function twoPeople() {
  const workspace = await pushWorkspace();
  const ada = await addUser(workspace, "ada", "admin");
  const bob = await addUser(workspace, "bob", "admin");
  const agent = await addAgentCreatedBy(workspace, ada, "ada-agent");
  await createProject(workspace, ada.credentials, "ENG");
  await setMember(workspace, "ENG", agent.id, "admin");
  return {
    ...workspace,
    app: appFor(workspace, { egressAllow: testNames }),
    ada: ada.credentials,
    bob: bob.credentials,
    agent,
  };
}

type TwoPeople = Awaited<ReturnType<typeof twoPeople>>;

function saveWebhook(
  { app }: TwoPeople,
  as: Credentials,
  url: string,
): Promise<Sent> {
  return send(app, "POST", "/api/v1/webhooks", { as, body: { url } });
}

function saveTeamChannel(
  { app }: TwoPeople,
  as: Credentials,
  url: string,
): Promise<Sent> {
  return send(app, "POST", "/api/v1/projects/ENG/chat-integrations", {
    as,
    body: { target: "discord", url },
  });
}

async function written(sending: Promise<Sent>): Promise<string> {
  const sent = await sending;
  expect([200, 201, 202], JSON.stringify(sent.body)).toContain(sent.status);
  return (sent.body as { id?: string } | null)?.id ?? "";
}

async function queueWebhookPing(
  { app, ada }: TwoPeople,
  url: string,
): Promise<void> {
  const id = await written(
    send(app, "POST", "/api/v1/webhooks", { as: ada, body: { url } }),
  );
  await written(send(app, "POST", `/api/v1/webhooks/${id}/ping`, { as: ada }));
}

async function queueChannelTest(
  { app, ada }: TwoPeople,
  id: string,
): Promise<void> {
  await written(
    send(app, "POST", `/api/v1/chat-integrations/${id}/ping`, { as: ada }),
  );
}

const queuedForAda: Record<
  string,
  (people: TwoPeople, url: string) => Promise<void>
> = {
  webhook: queueWebhookPing,
  "agent's webhook": async ({ app, pool, ada, agent }, url) => {
    const id = await written(
      send(app, "PUT", `/api/v1/agents/${agent.id}/webhook`, {
        as: ada,
        body: { url },
      }),
    );
    await pool.query(
      "INSERT INTO webhook_delivery (subscription_id, event_seq) SELECT $1, max(seq) FROM event WHERE type = 'webhook.ping'",
      [id],
    );
  },
  "personal chat channel": async (people, url) => {
    const { app, ada: as } = people;
    const body = { target: "discord", url, mentions: false };
    await queueChannelTest(
      people,
      await written(
        send(app, "POST", "/api/v1/me/chat-integrations", { as, body }),
      ),
    );
  },
  "Team chat channel": async (people, url) =>
    queueChannelTest(
      people,
      await written(saveTeamChannel(people, people.ada, url)),
    ),
  "push subscription": async (people, url) => {
    const { app, ada: as, pushService } = people;
    const device = { ...deviceOf(pushService, "laptop"), endpoint: url };
    await subscribe(people, as, device);
    await written(
      send(app, "POST", "/api/v1/me/push-subscriptions/test", { as }),
    );
  },
};

describe("host names that answer the first question and are slow afterwards", () => {
  test("a person and their agent have one lookup under way while another person's URL is saved, and their next lookup follows", async () => {
    const people = await twoPeople();
    const agent = await agentToken(people, people.agent);
    const names = holdDnsLookups();
    const first = saveWebhook(people, people.ada, "https://a.example.test/");
    await names.started("a.example.test");
    const further = [
      saveWebhook(people, people.ada, "https://b.example.test/"),
      saveTeamChannel(people, agent, "https://c.example.test/"),
    ];
    for (const waiting of ["b.example.test", "c.example.test"]) {
      await vi.waitFor(() =>
        expect(Resolver.prototype.resolve4).toHaveBeenCalledWith(waiting),
      );
    }

    const other = saveWebhook(people, people.bob, "https://bob.example.test/");
    await names.started("bob.example.test");
    names.answer("bob.example.test", "203.0.113.7");
    expect((await other).status).toBe(201);
    expect(names.asked).toEqual(["a.example.test", "bob.example.test"]);

    names.answering = "203.0.113.7";
    names.answer("a.example.test", "203.0.113.7");
    for (const saved of await Promise.all([first, ...further])) {
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    }
    expect(names.asked).toHaveLength(4);
    expect(names.mostOpen).toBe(2);
  });

  test.each(Object.entries(queuedForAda))(
    "a delivery to a person's %s waits for that person's lookup under way, and another person's delivery does not",
    async (receiverKind, queueForAda) => {
      const zone = `${receiverKind.replace(/\W+/g, "-").toLowerCase()}.example.test`;
      const people = await twoPeople();
      const receiver = await startReceiver();
      const { port } = new URL(receiver.url);
      const names = holdDnsLookups();
      names.answering = "127.0.0.1";
      const bobHook = await written(
        saveWebhook(people, people.bob, `http://bob.${zone}:${port}/bob`),
      );
      await written(
        send(people.app, "POST", `/api/v1/webhooks/${bobHook}/ping`, {
          as: people.bob,
        }),
      );
      await queueForAda(people, `http://ada.${zone}:${port}/ada`);
      const deps = dispatcherFor(people, testNames);
      await fanOut(database(people.pool));

      names.fallSilent();
      const saving = saveWebhook(people, people.ada, `https://a.${zone}/`);
      await names.started(`a.${zone}`);
      vi.mocked(Resolver.prototype.resolve4).mockClear();
      const sends: Promise<void>[] = [];
      await startDue(deps, new Map(), (sent) => sends.push(sent));
      await vi.waitFor(() =>
        expect(Resolver.prototype.resolve4).toHaveBeenCalledWith(`ada.${zone}`),
      );
      await names.started(`bob.${zone}`);
      names.answer(`bob.${zone}`, "127.0.0.1");
      await receiver.waitFor(1);
      expect(receiver.received.map(({ path }) => path)).toEqual(["/bob"]);
      expect(names.asked).toEqual([`a.${zone}`, `bob.${zone}`]);

      names.answering = "127.0.0.1";
      names.answer(`a.${zone}`, "203.0.113.7");
      expect((await saving).status).toBe(201);
      await Promise.all(sends);
      expect(receiver.received.map(({ path }) => path)).toContain("/ada");
    },
  );

  test("a name whose lookup took a second shares the place of silent names for ten minutes, and the same person's other names do not wait for it", async () => {
    fakeDeadlines();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    const names = holdDnsLookups();
    const asks = (hostname: string) =>
      personAsking.run("ada", () =>
        urlAllowed(testNames, `https://${hostname}/`),
      );

    const slow = asks("slow.example.test");
    await names.started("slow.example.test");
    now += 1_000;
    names.answer("slow.example.test", "203.0.113.7");
    expect(await slow).toBe(true);

    const silent = asks("silent.example.test");
    await names.started("silent.example.test");
    const again = asks("slow.example.test");
    names.answering = "203.0.113.7";
    expect(await asks("quick.example.test")).toBe(true);
    expect(names.asked).toEqual([
      "slow.example.test",
      "silent.example.test",
      "quick.example.test",
    ]);
    names.fail("silent.example.test");
    expect(await silent).toBe(false);
    expect(await again).toBe(true);

    names.fallSilent();
    const stillSilent = asks("silent.example.test");
    await names.started("silent.example.test");
    now += 10 * 60 * 1_000;
    names.answering = "203.0.113.7";
    expect(await asks("slow.example.test")).toBe(true);
    names.fail("silent.example.test");
    expect(await stillSilent).toBe(false);
  });

  test("the thousand names that were slow last are remembered", async () => {
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    const names = holdDnsLookups();
    const asks = (hostname: string) =>
      urlAllowed(testNames, `https://${hostname}/`);
    for (let index = 0; index <= 1_000; index += 1) {
      const slow = asks(`slow-${index}.example.test`);
      await names.started(`slow-${index}.example.test`);
      now = 1_000;
      names.answer(`slow-${index}.example.test`, "203.0.113.7");
      expect(await slow).toBe(true);
      now = 0;
    }

    names.fallSilent();
    const silent = asks("silent.example.test");
    await names.started("silent.example.test");
    const remembered = asks("slow-1.example.test");
    names.answering = "203.0.113.7";
    expect(await asks("slow-0.example.test")).toBe(true);
    expect(names.asked).toEqual(["silent.example.test", "slow-0.example.test"]);
    names.fail("silent.example.test");
    expect(await silent).toBe(false);
    expect(await remembered).toBe(true);
  });
});
