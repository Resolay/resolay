import { expect, test } from "vitest";
import { openApiDocument } from "../src/openapi.ts";
import { ProjectKey } from "../src/projects.ts";
import { listViewPreferencesRoute } from "../src/view-preferences.ts";

test("OpenAPI preserves a runtime constraint added to the legacy project query and copies it to team", () => {
  const { request } = listViewPreferencesRoute;
  const original = request.query;
  const input = { viewType: "allTasks", project: "ABCDEFGHIJ" };
  expect(original.safeParse(input).success).toBe(true);
  request.query = original.safeExtend({
    project: ProjectKey.max(9).optional().openapi({ description: "A key." }),
  });
  try {
    expect(request.query.safeParse(input).success).toBe(false);
    const parameters =
      openApiDocument().paths?.[listViewPreferencesRoute.path]?.get?.parameters;
    const schemaFor = (name: string) => {
      const parameter = parameters?.find(
        (parameter) => "name" in parameter && parameter.name === name,
      );
      return parameter && "schema" in parameter ? parameter.schema : undefined;
    };
    const project = schemaFor("project");
    expect(JSON.stringify(project)).toContain('"maxLength":9');
    expect(schemaFor("team")).toEqual(project);
  } finally {
    request.query = original;
  }
});
