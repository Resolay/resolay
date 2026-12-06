import { EventsPage, Label, LabelGroup } from "@resolay/schema";
import { describe, expect, test } from "vitest";
import { type Credentials, send } from "./client.ts";
import {
  addUser,
  createProject,
  setMember,
  setUpWorkspace,
  type Workspace,
} from "./fixtures.ts";

async function createGroup(
  workspace: Workspace,
  as: Credentials,
  body: { name: string; projectId?: string },
) {
  const sent = await send(workspace.app, "POST", "/api/v1/label-groups", {
    as,
    body,
  });
  expect(sent.status).toBe(201);
  return LabelGroup.parse(sent.body);
}

async function createLabel(
  workspace: Workspace,
  as: Credentials,
  body: { name: string; projectId?: string; groupId?: string },
) {
  const sent = await send(workspace.app, "POST", "/api/v1/labels", {
    as,
    body: { color: "#eb5757", ...body },
  });
  expect(sent.status).toBe(201);
  return Label.parse(sent.body);
}

async function names(workspace: Workspace, as: Credentials, path: string) {
  const sent = await send(workspace.app, "GET", path, { as });
  expect(sent.status).toBe(200);
  return (sent.body as { data: { name: string }[] }).data.map(
    (row) => row.name,
  );
}

describe("labels and label groups", () => {
  test("a project admin manages the project's labels, and only a workspace admin manages workspace-wide ones", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const eng = await createProject(workspace, mia.credentials, "ENG");
    const group = await createGroup(workspace, mia.credentials, {
      name: "Type",
      projectId: eng.id,
    });
    expect(group).toMatchObject({ projectId: eng.id, name: "Type" });
    const bug = await createLabel(workspace, mia.credentials, {
      name: "bug",
      projectId: eng.id,
      groupId: group.id,
    });
    expect(bug).toMatchObject({
      groupId: group.id,
      projectId: eng.id,
      color: "#eb5757",
    });
    for (const path of ["/api/v1/labels", "/api/v1/label-groups"]) {
      const refused = await send(workspace.app, "POST", path, {
        as: mia.credentials,
        body: { name: "Shared", color: "#eb5757" },
      });
      expect(refused.status).toBe(403);
    }
    const shared = await createLabel(workspace, workspace.admin, {
      name: "Shared",
    });
    expect(shared).toMatchObject({ groupId: null, projectId: null });
  });

  test("a list holds the workspace-wide entries, plus a visible project's when it is named", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const eng = await createProject(workspace, mia.credentials, "ENG");
    const ops = await createProject(workspace, workspace.admin, "OPS");
    await createGroup(workspace, mia.credentials, {
      name: "Area",
      projectId: eng.id,
    });
    await createGroup(workspace, workspace.admin, { name: "Kind" });
    await createGroup(workspace, workspace.admin, {
      name: "Team",
      projectId: ops.id,
    });
    await createLabel(workspace, mia.credentials, {
      name: "bug",
      projectId: eng.id,
    });
    await createLabel(workspace, workspace.admin, { name: "urgent" });
    await createLabel(workspace, workspace.admin, {
      name: "infra",
      projectId: ops.id,
    });
    const as = mia.credentials;
    expect(await names(workspace, as, "/api/v1/labels")).toEqual(["urgent"]);
    expect(await names(workspace, as, "/api/v1/labels?project=ENG")).toEqual([
      "bug",
      "urgent",
    ]);
    expect(await names(workspace, as, "/api/v1/label-groups")).toEqual([
      "Kind",
    ]);
    expect(
      await names(workspace, as, "/api/v1/label-groups?project=ENG"),
    ).toEqual(["Area", "Kind"]);
    for (const path of [
      "/api/v1/labels?project=OPS",
      "/api/v1/label-groups?project=OPS",
    ]) {
      const hidden = await send(workspace.app, "GET", path, { as });
      expect(hidden.status).toBe(404);
    }
  });

  test("a label belongs to the same project as its group", async () => {
    const workspace = await setUpWorkspace();
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const engGroup = await createGroup(workspace, workspace.admin, {
      name: "Area",
      projectId: eng.id,
    });
    const sharedGroup = await createGroup(workspace, workspace.admin, {
      name: "Kind",
    });
    for (const body of [
      { groupId: engGroup.id },
      { groupId: sharedGroup.id, projectId: eng.id },
    ]) {
      const sent = await send(workspace.app, "POST", "/api/v1/labels", {
        as: workspace.admin,
        body: { name: "bug", color: "#eb5757", ...body },
      });
      expect(sent.status).toBe(422);
      expect(sent.body).toMatchObject({
        type: "urn:resolay:problem:label-scope-mismatch",
      });
    }
    const unknown = await send(workspace.app, "POST", "/api/v1/labels", {
      as: workspace.admin,
      body: {
        name: "bug",
        color: "#eb5757",
        groupId: "01938f7e-5d2a-7c4e-9f1a-2b3c4d5e6f70",
      },
    });
    expect(unknown.status).toBe(404);
  });

  test("names are unique per scope, and workspace-wide names collide with each other", async () => {
    const workspace = await setUpWorkspace();
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const as = workspace.admin;
    await createLabel(workspace, as, { name: "bug" });
    await createGroup(workspace, as, { name: "Kind" });
    const post = (path: string, body: object) =>
      send(workspace.app, "POST", path, {
        as,
        body: { color: "#eb5757", ...body },
      });
    for (const [path, body] of [
      ["/api/v1/labels", { name: "bug" }],
      ["/api/v1/label-groups", { name: "Kind" }],
    ] as const) {
      const again = await post(path, body);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({
        type: "urn:resolay:problem:name-taken",
      });
      expect((await post(path, { ...body, projectId: eng.id })).status).toBe(
        201,
      );
      expect((await post(path, { ...body, projectId: eng.id })).status).toBe(
        409,
      );
    }
  });

  test("label and group writes append events that carry the project and the previous values", async () => {
    const workspace = await setUpWorkspace();
    const eng = await createProject(workspace, workspace.admin, "ENG");
    const as = workspace.admin;
    const group = await createGroup(workspace, as, {
      name: "Area",
      projectId: eng.id,
    });
    await send(workspace.app, "PATCH", `/api/v1/label-groups/${group.id}`, {
      as,
      body: { name: "Component" },
    });
    const bug = await createLabel(workspace, as, {
      name: "bug",
      projectId: eng.id,
    });
    const renamed = await send(
      workspace.app,
      "PATCH",
      `/api/v1/labels/${bug.id}`,
      { as, body: { name: "defect", color: "#f2994a" } },
    );
    expect(renamed.body).toMatchObject({ name: "defect", color: "#f2994a" });
    const moved = await send(
      workspace.app,
      "PATCH",
      `/api/v1/labels/${bug.id}`,
      { as, body: { groupId: group.id } },
    );
    expect(moved.status).toBe(400);
    const deleted = await send(
      workspace.app,
      "DELETE",
      `/api/v1/labels/${bug.id}`,
      { as },
    );
    expect(deleted.status).toBe(204);
    expect(await names(workspace, as, "/api/v1/labels?project=ENG")).toEqual(
      [],
    );
    const sent = await send(
      workspace.app,
      "GET",
      "/api/v1/events?types=label.*,label_group.*",
      { as },
    );
    const appended = EventsPage.parse(sent.body).data;
    expect(
      appended.map((event) => [
        event.type,
        event.projectId,
        "previous" in event.data ? event.data.previous : null,
      ]),
    ).toEqual([
      ["label_group.created", eng.id, null],
      ["label_group.updated", eng.id, { name: "Area" }],
      ["label.created", eng.id, null],
      ["label.updated", eng.id, { name: "bug", color: "#eb5757" }],
      ["label.deleted", eng.id, null],
    ]);
  });

  test("a plain member reads the project's labels and gets 403 on writes, and a non-member gets 404", async () => {
    const workspace = await setUpWorkspace();
    const mia = await addUser(workspace, "mia");
    const noah = await addUser(workspace, "noah");
    const eng = await createProject(workspace, workspace.admin, "ENG");
    await setMember(workspace, "ENG", mia.id);
    const group = await createGroup(workspace, workspace.admin, {
      name: "Area",
      projectId: eng.id,
    });
    const bug = await createLabel(workspace, workspace.admin, {
      name: "bug",
      projectId: eng.id,
    });
    expect(
      await names(workspace, mia.credentials, "/api/v1/labels?project=ENG"),
    ).toEqual(["bug"]);
    const writes: [string, string, unknown?][] = [
      [
        "POST",
        "/api/v1/labels",
        { name: "x", color: "#eb5757", projectId: eng.id },
      ],
      ["POST", "/api/v1/label-groups", { name: "x", projectId: eng.id }],
      ["PATCH", `/api/v1/labels/${bug.id}`, { name: "x" }],
      ["PATCH", `/api/v1/label-groups/${group.id}`, { name: "x" }],
      ["DELETE", `/api/v1/labels/${bug.id}`],
    ];
    for (const [as, expected] of [
      [mia.credentials, 403],
      [noah.credentials, 404],
    ] as const) {
      for (const [method, path, body] of writes) {
        const sent = await send(workspace.app, method, path, { as, body });
        expect([method, path, sent.status]).toEqual([method, path, expected]);
      }
    }
  });
});
