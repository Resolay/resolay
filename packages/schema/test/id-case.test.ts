import { expect, test } from "vitest";
import * as schema from "../src/index.ts";

const upper = "0199AAAA-BBBB-7CCC-8DDD-EEEEEEFFFFFF";
const ids = Object.entries(schema).flatMap(([name, value]) =>
  /^[A-Z]\w*Id$/.test(name) && value instanceof schema.ActorId.constructor
    ? [[name, value as typeof schema.ActorId] as const]
    : [],
);

test.each(ids)("%s gives the lower-case form of a UUID", (_name, id) => {
  expect(id.parse(upper)).toBe(upper.toLowerCase());
});

test("the check covers the IDs of people, teams, and tasks", () => {
  expect(ids.map(([name]) => name)).toEqual(
    expect.arrayContaining(["ActorId", "ProjectId", "TaskId"]),
  );
});
