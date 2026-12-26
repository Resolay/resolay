import type { OpenApiGeneratorV31 } from "@asteasolutions/zod-to-openapi";
import { teamFilterDeprecation } from "./webhooks.ts";

type Document = ReturnType<OpenApiGeneratorV31["generateDocument"]>;
type Schema = NonNullable<
  NonNullable<Document["components"]>["schemas"]
>[string];

function objectSchema(schema: Schema | undefined) {
  return schema && !("$ref" in schema) ? schema : undefined;
}

function addProperty(
  schema: Schema | undefined,
  legacy: string,
  twin: string,
  alias: Schema,
  response = true,
) {
  const object = objectSchema(schema);
  if (
    !object?.properties?.[legacy] ||
    (response && object.additionalProperties === false)
  ) {
    throw new Error(`Cannot document ${twin} beside ${legacy}.`);
  }
  object.properties[twin] = alias;
}

const teamId = { $ref: "#/components/schemas/ProjectId" };
const nullableTeamId = { anyOf: [teamId, { type: "null" }] } satisfies Schema;

function documentResponseAliases(
  schemas: NonNullable<NonNullable<Document["components"]>["schemas"]>,
) {
  for (const name of ["Task", "TaskSummary", "ResolvedTask", "Status"]) {
    addProperty(schemas[name], "projectId", "teamId", teamId);
  }
  for (const name of ["Label", "LabelGroup", "ViewPreferences"]) {
    addProperty(schemas[name], "projectId", "teamId", nullableTeamId);
  }
  const projectScope = objectSchema(schemas.ChatScope)?.oneOf?.[0];
  addProperty(projectScope, "projectId", "teamId", teamId);
  for (const caller of objectSchema(schemas.Me)?.oneOf ?? []) {
    addProperty(objectSchema(caller)?.allOf?.[1], "projects", "teams", {
      type: "array",
      items: { $ref: "#/components/schemas/JoinedProject" },
      description: "The teams the caller has joined.",
    });
  }
  for (const branch of objectSchema(schemas.Event)?.oneOf ?? []) {
    if (!("$ref" in branch))
      throw new Error("Expected an event component reference.");
    const event = schemas[branch.$ref.slice("#/components/schemas/".length)];
    addProperty(event, "projectId", "teamId", nullableTeamId);
  }
  for (const [name, alias] of [
    ["TaskUpdatedEvent", teamId],
    ["StatusUpdatedEvent", teamId],
    ["LabelUpdatedEvent", nullableTeamId],
    ["LabelGroupUpdatedEvent", nullableTeamId],
  ] as const) {
    const data = objectSchema(schemas[name])?.properties?.data;
    addProperty(
      objectSchema(data)?.properties?.previous,
      "projectId",
      "teamId",
      alias,
    );
  }
}

export function documentTeamAliases(document: Document): Document {
  const schemas = document.components?.schemas ?? {};
  documentResponseAliases(schemas);
  for (const [name, alias] of [
    ["UpdateTask", teamId],
    ["CreateLabel", nullableTeamId],
    ["CreateLabelGroup", nullableTeamId],
  ] as const) {
    addProperty(
      schemas[name],
      "projectId",
      "teamId",
      {
        ...alias,
        description: "Alias for projectId. Use one name per request.",
      },
      false,
    );
  }
  const teamIds = {
    type: "array",
    items: teamId,
    maxItems: 100,
    description: "Alias for projectIds. Use one name per request.",
  } satisfies Schema;
  addProperty(
    schemas.WebhookFilterInput,
    "projectIds",
    "teamIds",
    teamIds,
    false,
  );
  addProperty(
    schemas.CreateWebhookFilter,
    "projectIds",
    "teamIds",
    { ...teamIds, deprecated: true, description: teamFilterDeprecation },
    false,
  );

  for (const path of [
    "/api/v1/tasks",
    "/api/v1/task-spans",
    "/api/v1/labels",
    "/api/v1/label-groups",
    "/api/v1/view-preferences",
  ]) {
    const parameters = document.paths?.[path]?.get?.parameters;
    const project = parameters?.find(
      (parameter) =>
        "name" in parameter &&
        parameter.in === "query" &&
        parameter.name === "project",
    );
    if (!parameters || !project || !("name" in project) || project.required) {
      throw new Error(`Expected an optional project query on ${path}.`);
    }
    if (path === "/api/v1/view-preferences") {
      project.description =
        "For allTasks, activeTasks and backlog, provide either project or team. Other views take neither.";
    }
    parameters.push({
      ...structuredClone(project),
      name: "team",
      description: `Alias for project. ${project.description ?? "Use one name per request."}`,
    });
  }
  return document;
}
