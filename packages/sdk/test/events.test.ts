import { type Event, listEventsRoute } from "@resolay/schema";
import { describe, expect, expectTypeOf, test } from "vitest";
import { ZodError } from "zod";
import { createClient, readEvents } from "../src/index.ts";

const id = "0190f6a0-0000-7000-8000-000000000001";

function ping(seq: number) {
  return {
    id,
    seq,
    occurredAt: "2026-12-06T10:00:00.000Z",
    actor: { id, kind: "human" },
    subject: { type: "webhook", id },
    taskId: null,
    projectId: null,
    schemaVersion: 1,
    type: "webhook.ping",
    data: { object: { id } },
  };
}

function exploded(seq: number) {
  return {
    ...ping(seq),
    subject: { type: "volcano", id },
    type: "volcano.exploded",
    data: { lava: ["hot"] },
  };
}

function clientOf(log: { seq: number }[]) {
  return createClient({
    baseUrl: "https://resolay.example.test",
    fetch: async (input) => {
      const { searchParams } = new URL(String(input));
      const after = Number(searchParams.get("after"));
      const data = log
        .filter(({ seq }) => seq > after)
        .slice(0, Number(searchParams.get("limit")));
      return Response.json({ data, lastSeq: data.at(-1)?.seq ?? after });
    },
  });
}

describe("readEvents", () => {
  test("marks each event of a page as known or unknown", async () => {
    const page = await readEvents(clientOf([ping(1), exploded(2)]), {
      after: 0,
      limit: 10,
    });
    expect(page).toEqual({
      data: [
        { known: true, event: ping(1) },
        { known: false, event: exploded(2) },
      ],
      lastSeq: 2,
    });
    for (const received of page.data) {
      if (received.known) {
        expectTypeOf(received.event).toEqualTypeOf<Event>();
      } else {
        expectTypeOf(received.event.type).toEqualTypeOf<string>();
        expectTypeOf(received.event.subject.type).toEqualTypeOf<string>();
        expectTypeOf(received.event.data).toEqualTypeOf<unknown>();
      }
    }
  });

  test("lets a poller get past a page that holds an unknown type", async () => {
    const client = clientOf([ping(1), exploded(2), ping(3)]);
    const query = { after: 1, limit: 1 };
    await expect(client.request(listEventsRoute, { query })).rejects.toThrow(
      ZodError,
    );
    const onUnreadable = () => {};
    await expect(
      client.request(listEventsRoute, { query, onUnreadable }),
    ).resolves.toEqual({
      data: [],
      lastSeq: 2,
    });
    const incomplete = { seq: 2, type: "volcano.exploded" };
    await expect(
      clientOf([incomplete]).request(listEventsRoute, { query, onUnreadable }),
    ).rejects.toThrow(ZodError);
    const { lastSeq } = await readEvents(client, query);
    expect(await readEvents(client, { after: lastSeq, limit: 1 })).toEqual({
      data: [{ known: true, event: ping(3) }],
      lastSeq: 3,
    });
  });

  test.each([
    ["an unknown type with a broken envelope", { ...exploded(1), seq: "1" }],
    ["a known type with a broken envelope", { ...ping(1), actor: null }],
    [
      "a known type with an unknown subject",
      { ...ping(1), subject: exploded(1).subject },
    ],
    ["a known type with broken data", { ...ping(1), data: {} }],
  ])("rejects %s", async (_, event) => {
    const client = createClient({
      fetch: async () => Response.json({ data: [event], lastSeq: 1 }),
    });
    await expect(readEvents(client, {})).rejects.toThrow(ZodError);
  });
});
