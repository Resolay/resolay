import { teamAlias } from "@resolay/schema";
import type { z } from "zod";

type Aliased<Schema extends z.ZodType> = ReturnType<typeof teamAlias<Schema>>;

type QueryRoute = { request: { query: z.ZodType } };

export function withTeamQuery<Route extends QueryRoute>(
  route: Route,
): Omit<Route, "request"> & {
  request: Omit<Route["request"], "query"> & {
    query: Aliased<Route["request"]["query"]>;
  };
};
export function withTeamQuery(route: QueryRoute) {
  const { request, ...rest } = route;
  const { query } = request;
  return {
    ...rest,
    request: { ...request, query: teamAlias(query, "project", "team") },
  };
}

type BodyRoute = {
  request: {
    body: {
      required: true;
      content: { "application/json": { schema: z.ZodType } };
    };
  };
};

export function withTeamBody<Route extends BodyRoute>(
  route: Route,
  legacy: string,
  team: string,
  nested?: string,
): Omit<Route, "request"> & {
  request: Omit<Route["request"], "body"> & {
    body: {
      required: true;
      content: {
        "application/json": {
          schema: Aliased<
            Route["request"]["body"]["content"]["application/json"]["schema"]
          >;
        };
      };
    };
  };
};
export function withTeamBody(
  route: BodyRoute,
  legacy: string,
  team: string,
  nested?: string,
) {
  const { request, ...rest } = route;
  const { schema } = request.body.content["application/json"];
  return {
    ...rest,
    request: {
      ...request,
      body: {
        required: true,
        content: {
          "application/json": {
            schema: teamAlias(schema, legacy, team, nested),
          },
        },
      },
    },
  };
}
