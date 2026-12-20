import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
} from "@asteasolutions/zod-to-openapi";
import { z } from "@hono/zod-openapi";
import { afterAll, beforeAll, expect, test } from "vitest";
import {
  oasdiffIn,
  openApiBreakingChanges,
} from "../../../scripts/api-check.ts";
import { User } from "../src/actors.ts";
import { openApiDocumentConfig } from "../src/openapi.ts";
import { page } from "../src/pagination.ts";
import { ListedUser, listUsersRoute } from "../src/users.ts";

const comparingGeneratedResponses = { timeout: 120_000 };
let directory: string;
let oasdiff: string;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), "resolay-oasdiff-"));
  oasdiff = oasdiffIn(directory);
}, 120_000);

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function document(item: z.ZodType, user: z.ZodType = User) {
  const registry = new OpenAPIRegistry();
  registry.register("User", user);
  registry.registerPath({
    ...listUsersRoute,
    responses: {
      ...listUsersRoute.responses,
      200: {
        ...listUsersRoute.responses[200],
        content: { "application/json": { schema: page(item) } },
      },
    },
  });
  return new OpenApiGeneratorV31(registry.definitions).generateDocument(
    openApiDocumentConfig,
  );
}

test(
  "passes when a renamed response component extends the released object with a required field",
  comparingGeneratedResponses,
  () => {
    const extended = document(ListedUser);
    expect(extended.components?.schemas?.ListedUser).toMatchObject({
      allOf: [
        { $ref: "#/components/schemas/User" },
        { type: "object", required: ["totpEnabled"] },
      ],
    });
    expect(
      openApiBreakingChanges(
        document(User) as never,
        extended as never,
        oasdiff,
      ),
    ).toEqual([]);
  },
);

test(
  "fails when the extended response component loses an inherited required field",
  comparingGeneratedResponses,
  () => {
    const userWithoutRole = User.omit({ role: true }).openapi("User");
    const listedWithoutRole = userWithoutRole
      .extend({ totpEnabled: ListedUser.shape.totpEnabled })
      .openapi("ListedUser");
    const head = document(listedWithoutRole, userWithoutRole);
    expect(head.components?.schemas?.ListedUser).toHaveProperty(
      "allOf.0.$ref",
      "#/components/schemas/User",
    );
    expect(
      openApiBreakingChanges(
        document(ListedUser) as never,
        head as never,
        oasdiff,
      ),
    ).toEqual([
      expect.objectContaining({
        at: "GET /api/v1/users",
        id: "response-required-property-removed",
        text: expect.stringContaining("`data/items/role`"),
      }),
    ]);
  },
);

test(
  "the legacy subscription filter keeps its required fields when its generated extension is flattened",
  comparingGeneratedResponses,
  () => {
    const filter = z
      .strictObject({ projectIds: z.array(z.string()) })
      .openapi("WebhookFilter");
    const owner = { involvesOwner: z.boolean() };
    const legacy = filter.extend(owner).openapi("SubscriptionFilter");
    const current = z
      .strictObject({
        ...filter.shape,
        ...owner,
        teamIds: z.array(z.string()).optional(),
      })
      .openapi("SubscriptionFilter");
    const before = document(legacy);
    expect(before.components?.schemas?.SubscriptionFilter).toMatchObject({
      allOf: [
        { $ref: "#/components/schemas/WebhookFilter" },
        { additionalProperties: false },
      ],
    });
    expect(
      openApiBreakingChanges(
        before as never,
        document(current) as never,
        oasdiff,
      ),
    ).toEqual([]);
    const withoutOwner = document(
      current.omit({ involvesOwner: true }).openapi("SubscriptionFilter"),
    );
    expect(
      openApiBreakingChanges(before as never, withoutOwner as never, oasdiff),
    ).toContainEqual(
      expect.objectContaining({
        id: "response-required-property-removed",
        text: expect.stringContaining("involvesOwner"),
      }),
    );
  },
);
