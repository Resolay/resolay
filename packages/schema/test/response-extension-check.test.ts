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
        { $ref: "#/components/schemas/UserWithWorkspaceRole" },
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
  "compares the field that an extended response component rewrites",
  comparingGeneratedResponses,
  () => {
    const rewriting = (displayName: z.ZodType) => {
      const head = document(
        User.extend({
          totpEnabled: ListedUser.shape.totpEnabled,
          displayName,
        }).openapi("ListedUser"),
      );
      expect(head.components?.schemas?.ListedUser).toHaveProperty(
        "allOf.1.properties.displayName",
      );
      return openApiBreakingChanges(
        document(ListedUser) as never,
        head as never,
        oasdiff,
      );
    };
    expect(
      rewriting(z.string().max(100).openapi({ description: "The name." })),
    ).toEqual([]);
    expect(rewriting(z.number())).not.toEqual([]);
  },
);

test(
  "fails when a nested closed response object gains an optional field",
  comparingGeneratedResponses,
  () => {
    const released = z.strictObject({
      projectIds: z.array(z.string()),
      involvesOwner: z.boolean(),
    });
    const updated = released.extend({
      teamIds: z.array(z.string()).optional(),
    });
    const withFilter = (filter: typeof released | typeof updated) =>
      document(z.object({ filter }));
    expect(
      openApiBreakingChanges(
        withFilter(released) as never,
        withFilter(updated) as never,
        oasdiff,
      ),
    ).toContainEqual(
      expect.objectContaining({
        id: "response-closed-object-property-added",
        text: expect.stringContaining("/data/items/filter/teamIds"),
      }),
    );
  },
);
