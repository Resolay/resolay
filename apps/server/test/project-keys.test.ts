import { EventsPage, Project } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";
import {
  newTask,
  patchTask,
  person,
  readTask,
  refused,
  written,
} from "./task-fixtures.ts";

function patchProject(
  workspace: Workspace,
  key: string,
  body: Record<string, unknown>,
  as: Credentials = workspace.admin,
) {
  return send(workspace.app, "PATCH", `/api/v1/projects/${key}`, {
    as,
    body,
  });
}

async function renamed(
  workspace: Workspace,
  key: string,
  body: Record<string, unknown>,
): Promise<Project> {
  const sent = await patchProject(workspace, key, body);
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return Project.parse(sent.body);
}

async function engWithTasks(workspace: Workspace, titles: readonly string[]) {
  const eng = await createProject(workspace, workspace.admin, "ENG");
  for (const title of titles) {
    await newTask(workspace, workspace.admin, { projectId: eng.id, title });
  }
  return eng;
}

describe("project name and key", () => {
  test("a new key and name give every task of the project the new identifier", async () => {
    const workspace = await setUpWorkspace();
    const eng = await engWithTasks(workspace, ["First", "Second"]);
    const project = await renamed(workspace, "ENG", {
      key: "NEW",
      name: "New name",
    });
    expect(project).toMatchObject({ id: eng.id, key: "NEW", name: "New name" });
    for (const [ref, title] of [
      ["NEW-1", "First"],
      ["NEW-2", "Second"],
    ] as const) {
      expect(await readTask(workspace, workspace.admin, ref)).toMatchObject({
        identifier: ref,
        title,
      });
    }
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=project.updated",
      { as: workspace.admin },
    );
    expect(
      EventsPage.parse(sent.body).data.map((event) =>
        event.type === "project.updated" ? event.data.previous : null,
      ),
    ).toEqual([{ key: "ENG", name: "ENG project" }]);
  });

  test("a former key resolves through the Team route and returns the current key", async () => {
    const workspace = await setUpWorkspace();
    const team = await createProject(workspace, workspace.admin, "ENG");
    await renamed(workspace, "ENG", { key: "CORE" });
    const former = await send(workspace.app, "GET", "/api/v1/teams/ENG", {
      as: workspace.admin,
    });
    const current = await send(workspace.app, "GET", "/api/v1/projects/CORE", {
      as: workspace.admin,
    });
    expect([former.status, former.text]).toEqual([200, current.text]);
    expect(former.body).toMatchObject({ id: team.id, key: "CORE" });
  });

  test("every identifier a task has ever had resolves to that task and to no other", async () => {
    const workspace = await setUpWorkspace();
    const eng = await engWithTasks(workspace, ["First"]);
    const ops = await createProject(workspace, workspace.admin, "OPS");
    await newTask(workspace, workspace.admin, {
      projectId: ops.id,
      title: "Ops first",
    });
    const first = await readTask(workspace, workspace.admin, "ENG-1");
    await renamed(workspace, "ENG", { key: "CORE" });
    written(
      await patchTask(workspace, workspace.admin, "CORE-1", {
        projectId: ops.id,
      }),
    );
    await renamed(workspace, "OPS", { key: "RUN" });
    for (const ref of ["ENG-1", "CORE-1", "OPS-2", "RUN-2", first.id]) {
      expect(await readTask(workspace, workspace.admin, ref)).toMatchObject({
        id: first.id,
        identifier: "RUN-2",
        projectId: ops.id,
      });
    }
    expect(await readTask(workspace, workspace.admin, "OPS-1")).toMatchObject({
      title: "Ops first",
    });
    const next = await newTask(workspace, workspace.admin, {
      projectId: eng.id,
      title: "Second",
    });
    expect(next.identifier).toBe("CORE-2");
  });

  test("a key once used by a project stays reserved for it, so another project gets 409", async () => {
    const workspace = await setUpWorkspace();
    await engWithTasks(workspace, []);
    await createProject(workspace, workspace.admin, "OPS");
    await renamed(workspace, "ENG", { key: "NEW" });
    refused(
      await patchProject(workspace, "OPS", { key: "ENG" }),
      "project-key-taken",
    );
    refused(
      await patchProject(workspace, "OPS", { key: "NEW" }),
      "project-key-taken",
    );
    refused(
      await send(workspace.app, "POST", "/api/v1/projects", {
        as: workspace.admin,
        body: { key: "ENG", name: "Squatter" },
      }),
      "project-key-taken",
    );
  });

  test("a project may switch back to one of its own earlier keys", async () => {
    const workspace = await setUpWorkspace();
    await engWithTasks(workspace, ["First"]);
    await renamed(workspace, "ENG", { key: "NEW" });
    expect(await renamed(workspace, "NEW", { key: "ENG" })).toMatchObject({
      key: "ENG",
    });
    expect(
      (await readTask(workspace, workspace.admin, "NEW-1")).identifier,
    ).toBe("ENG-1");
  });

  test("a project path with an earlier key resolves to the project", async () => {
    const workspace = await setUpWorkspace();
    const eng = await engWithTasks(workspace, []);
    await renamed(workspace, "ENG", { key: "NEW" });
    for (const path of [
      "/api/v1/projects/ENG",
      "/api/v1/projects/ENG/members",
      "/api/v1/projects/ENG/statuses",
      "/api/v1/tasks?project=ENG",
      "/api/v1/labels?project=ENG",
    ]) {
      const sent = await send(workspace.app, "GET", path, {
        as: workspace.admin,
      });
      expect(sent.status, path).toBe(200);
    }
    const read = await send(workspace.app, "GET", "/api/v1/projects/ENG", {
      as: workspace.admin,
    });
    expect(Project.parse(read.body)).toMatchObject({ id: eng.id, key: "NEW" });
  });

  test("a task number is never reused in a project, even after its task moves out", async () => {
    const workspace = await setUpWorkspace();
    const eng = await engWithTasks(workspace, ["First", "Leaves"]);
    const ops = await createProject(workspace, workspace.admin, "OPS");
    const leaves = await readTask(workspace, workspace.admin, "ENG-2");
    written(
      await patchTask(workspace, workspace.admin, "ENG-2", {
        projectId: ops.id,
      }),
    );
    const next = await newTask(workspace, workspace.admin, {
      projectId: eng.id,
      title: "Third",
    });
    expect(next.identifier).toBe("ENG-3");
    expect((await readTask(workspace, workspace.admin, "ENG-2")).id).toBe(
      leaves.id,
    );
  });

  test("the first project, made by setup, changes its name and key like any other", async () => {
    const workspace = await setUpWorkspace();
    const project = await renamed(workspace, "ACM", {
      key: "HQ",
      name: "Headquarters",
    });
    expect(project).toMatchObject({ key: "HQ", name: "Headquarters" });
  });

  test("only a project admin or a workspace admin changes the name or the key", async () => {
    const workspace = await setUpWorkspace();
    await engWithTasks(workspace, []);
    const member = await person(workspace, "mia");
    const lead = await person(workspace, "lead");
    await setMember(workspace, "ENG", member.id);
    await setMember(workspace, "ENG", lead.id, "admin");
    refused(
      await patchProject(workspace, "ENG", { key: "MIA" }, member.credentials),
      "forbidden",
    );
    const sent = await patchProject(
      workspace,
      "ENG",
      { key: "LEAD", name: "Lead's" },
      lead.credentials,
    );
    expect(sent.status).toBe(200);
  });

  test("two projects racing for one new key: exactly one gets it", async () => {
    const workspace = await setUpWorkspace();
    const keys = ["AAA", "BBB", "CCC", "DDD"];
    for (const key of keys) {
      await createProject(workspace, workspace.admin, key);
    }
    const sent = await Promise.all(
      keys.map((key) => patchProject(workspace, key, { key: "WIN" })),
    );
    expect(sent.map((each) => each.status).sort()).toEqual([
      200, 409, 409, 409,
    ]);
  });
});
