import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  createProjectRoute,
  createTeamRoute,
  DeletedTeam,
  deleteTeamRoute,
  getActorRoute,
  getProjectRoute,
  getTeamDeletionPreviewRoute,
  getTeamRoute,
  JoinableTeam,
  joinProjectRoute,
  joinTeamRoute,
  listActorsRoute,
  listDeletedTeamsRoute,
  listJoinableTeamsRoute,
  listProjectMembersRoute,
  listProjectsRoute,
  listTeamMembersRoute,
  listTeamsRoute,
  type Project,
  ProjectId,
  type ProjectMember,
  removeProjectMemberRoute,
  removeTeamMemberRoute,
  restoreTeamRoute,
  setProjectMemberRoute,
  setTeamMemberRoute,
  TeamDeletionReceipt,
  updateProjectRoute,
  updateTeamRoute,
} from "@resolay/schema";
import {
  and,
  asc,
  eq,
  gt,
  ilike,
  isNull,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Context } from "hono";
import { audit } from "../../auth/audit.ts";
import { actsAsWorkspaceAdmin } from "../../auth/scopes.ts";
import { one, readSnapshot } from "../../db/client.ts";
import {
  holdManagedTeam,
  holdMembership,
  holdTeamForVisibility,
} from "../../db/held-teams.ts";
import { holdCallerRole, lockTaskGraph, lockTeams } from "../../db/locks.ts";
import {
  actorSummaries,
  createProject,
  joinsTeam,
  memberKey,
  membersQuery,
  type ProjectRefusal,
  projectFor,
  projectKeyIs,
  pullRequestRulesOf,
  pullRequestStatusesColumn,
  readsTeam,
  reserveProjectKey,
  savePullRequestStatuses,
  statusesOf,
  toActorSummary,
  toProject,
  toProjectMember,
  toProjectSnapshot,
} from "../../db/projects.ts";
import {
  activeProject,
  actor,
  project,
  projectMember,
} from "../../db/schema.ts";
import { returnDelegatedTasks } from "../../db/tasks.ts";
import {
  changeTeamDeletion,
  restorableTeams,
  storedTeamRefusal,
  type TeamChange,
  teamDeletionPreview,
} from "../../db/team-deletion.ts";
import { readWorkspace } from "../../db/workspace.ts";
import { projectAccessChanged } from "../../events/actor-events.ts";
import {
  newEvent,
  previousValues,
  transactWithEvents,
} from "../../events/log.ts";
import type { AppDependencies } from "../app.ts";
import {
  type AppEnv,
  authorize,
  authorizeHuman,
  authorizeSession,
  authorizeVisibilityChange,
  authorizeVisit,
  clientInfo,
  visiting,
} from "../caller.ts";
import {
  idempotencyRequest,
  replayHeaders,
  transactIdempotently,
  unanswered,
} from "../idempotency.ts";
import { decodeCursor, pageOf } from "../pagination.ts";
import { problem } from "../problem.ts";
import { registerTeamRoute } from "../team-routes.ts";

export function registerProjectRoutes(
  app: OpenAPIHono<AppEnv>,
  { db, secretKey }: AppDependencies,
): void {
  app.openapi(listActorsRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { limit, cursor, includeDeactivated, handle, q } =
      c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const escaped = (text: string) => text.replace(/[\\%_]/g, "\\$&");
    const withoutAt = q?.startsWith("@") ? q.slice(1) : q;
    const match =
      q === undefined
        ? undefined
        : withoutAt
          ? or(
              ilike(actor.handle, `%${escaped(withoutAt)}%`),
              ilike(actor.displayName, `%${escaped(q)}%`),
            )
          : ilike(actor.displayName, `%${escaped(q)}%`);
    const rows = await actorSummaries(db)
      .where(
        and(
          ne(actor.kind, "system"),
          includeDeactivated ? undefined : isNull(actor.deactivatedAt),
          handle === undefined ? undefined : eq(actor.handle, handle),
          match,
          start.after ? gt(actor.id, start.after) : undefined,
        ),
      )
      .orderBy(asc(actor.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toActorSummary), 200);
  });

  app.openapi(getActorRoute, async (c) => {
    const auth = authorize(c, "read");
    if ("denied" in auth) return auth.denied;
    const { id } = c.req.valid("param");
    const [row] = await actorSummaries(db).where(
      and(eq(actor.id, id), ne(actor.kind, "system")),
    );
    if (!row) return problem(c, "not-found");
    return c.json(toActorSummary(row), 200);
  });

  registerTeamRoute(app, [listProjectsRoute, listTeamsRoute], async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const { actor: me } = auth.caller;
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select({
        id: project.id,
        row: project,
        myRole: projectMember.role,
        pullRequestStatuses: pullRequestStatusesColumn,
      })
      .from(project)
      .leftJoin(
        projectMember,
        and(
          eq(projectMember.projectId, project.id),
          eq(projectMember.actorId, me.id),
        ),
      )
      .where(
        and(
          readsTeam(auth.caller, project.id),
          start.after
            ? gt(project.id, ProjectId.parse(start.after))
            : undefined,
        ),
      )
      .orderBy(asc(project.id))
      .limit(limit + 1);
    return c.json(pageOf(rows, limit, toProject), 200);
  });

  registerTeamRoute(app, [createProjectRoute, createTeamRoute], async (c) => {
    const auth = authorizeHuman(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth;
    const { result } = await transactWithEvents<
      { problem: "project-key-taken" | "team-creation-restricted" } | Project
    >(db, async (tx) => {
      const workspace = await readWorkspace(tx, { lock: "share" });
      const caller = await holdCallerRole(tx, auth.caller);
      if (!actsAsWorkspaceAdmin(caller)) {
        if (workspace?.settings.teamCreation === "admins") {
          return {
            result: { problem: "team-creation-restricted" },
            events: [],
          };
        }
      }
      const created = await createProject(
        tx,
        user,
        c.req.valid("json"),
        user.id,
      );
      return "problem" in created
        ? { result: created, events: [] }
        : { result: created.project, events: created.events };
    });
    if ("problem" in result) return problem(c, result.problem);
    return c.json(result, 201);
  });

  registerTeamRoute(app, [getProjectRoute, getTeamRoute], async (c) => {
    const auth = await authorizeVisit(c, db);
    if ("denied" in auth) return auth.denied;
    const { key } = c.req.valid("param");
    const lookup = await projectFor(db, auth.caller, projectKeyIs(key), "read");
    if ("problem" in lookup) return problem(c, lookup.problem);
    return c.json(toProject(lookup.found), 200);
  });

  app.openapi(getTeamDeletionPreviewRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    if (auth.caller.authority !== "full") return problem(c, "session-required");
    const { key } = c.req.valid("param");
    const preview = await db.transaction(
      (tx) =>
        teamDeletionPreview(tx, auth.user.id, projectKeyIs(key), secretKey),
      readSnapshot,
    );
    if ("problem" in preview) return problem(c, preview.problem);
    return c.json(preview, 200);
  });

  app.openapi(listDeletedTeamsRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    if (auth.caller.authority !== "full") return problem(c, "session-required");
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await restorableTeams(
      db,
      auth.caller,
      start.after ? gt(project.id, ProjectId.parse(start.after)) : undefined,
    )
      .orderBy(project.id)
      .limit(limit + 1);
    return c.json(
      pageOf(rows, limit, ({ row, ledProjects }) =>
        DeletedTeam.parse({
          ledProjects,
          ...row,
          deletedAt: row.deletedAt?.toISOString(),
          deletionDeadline: row.deletionDeadline?.toISOString(),
          generation: row.deletionGeneration,
        }),
      ),
      200,
    );
  });

  async function writeDeletion(
    c: Context<AppEnv>,
    where: SQL,
    change: TeamChange,
    key: string,
  ) {
    const auth = authorizeSession(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    if (auth.caller.authority !== "full") return problem(c, "session-required");
    const run = await transactIdempotently(
      db,
      idempotencyRequest(c, auth.user.id, key, change),
      (tx) =>
        changeTeamDeletion(
          tx,
          auth.caller,
          where,
          change,
          secretKey,
          clientInfo(c),
        ),
      (body) => ({ status: 200, body }),
    );
    if (run.outcome !== "answered") return unanswered(c, run);
    const receipt = TeamDeletionReceipt.parse(run.response.body);
    if (run.replayed) {
      const refusal = await storedTeamRefusal(db, auth.caller, receipt.teamId);
      if (refusal) return problem(c, refusal.problem);
    }
    return c.json(receipt, 200, replayHeaders(run.replayed));
  }
  app.openapi(deleteTeamRoute, (c) =>
    writeDeletion(
      c,
      projectKeyIs(c.req.valid("param").key),
      c.req.valid("json"),
      c.req.valid("header")["idempotency-key"],
    ),
  );
  app.openapi(restoreTeamRoute, (c) =>
    writeDeletion(
      c,
      eq(project.id, c.req.valid("param").id),
      c.req.valid("json"),
      c.req.valid("header")["idempotency-key"],
    ),
  );

  registerTeamRoute(app, [updateProjectRoute, updateTeamRoute], async (c) => {
    const { pullRequestStatuses: chosen = {}, ...change } = c.req.valid("json");
    const { visibility } = change;
    const auth =
      visibility === undefined
        ? authorize(c, "tasks:write")
        : authorizeVisibilityChange(c);
    if ("denied" in auth) return auth.denied;
    const { actor: me } = auth.caller;
    const team = projectKeyIs(c.req.valid("param").key);
    const { result } = await transactWithEvents<
      | ProjectRefusal
      | { problem: "project-key-taken" | "status-not-in-project" }
      | Project
    >(db, async (tx) => {
      const held =
        visibility === undefined
          ? null
          : await holdTeamForVisibility(tx, auth.caller, team, visibility);
      if (visibility === undefined) await holdCallerRole(tx, auth.caller);
      const strength = change.key === undefined ? "no key update" : "update";
      const lookup =
        held?.lookup ??
        (await holdManagedTeam(tx, auth.caller, team, strength));
      const delegates = held?.delegates ?? [];
      if ("problem" in lookup) return { result: lookup, events: [] };
      const { row: before, myRole } = lookup.found;
      const own = await statusesOf(tx, before.id);
      if (
        Object.values(chosen).some(
          (id) => id && !own.some((status) => status.id === id),
        )
      ) {
        return { result: { problem: "status-not-in-project" }, events: [] };
      }
      if (
        change.key !== undefined &&
        !(await reserveProjectKey(tx, change.key, before.id))
      ) {
        return { result: { problem: "project-key-taken" }, events: [] };
      }
      await savePullRequestStatuses(tx, before.id, chosen);
      const row =
        Object.keys(change).length === 0
          ? before
          : one(
              await tx
                .update(project)
                .set(change)
                .where(eq(project.id, before.id))
                .returning(),
            );
      const after = toProjectSnapshot(row);
      const previous = previousValues(toProjectSnapshot(before), after);
      if (previous.visibility !== undefined) {
        await audit(tx, {
          action: "teamVisibilityChange",
          outcome: "success",
          actorId: me.id,
          userId: me.id,
          client: clientInfo(c),
          detail: {
            teamId: row.id,
            from: before.visibility,
            to: row.visibility,
          },
        });
      }
      const returned =
        previous.visibility === "public"
          ? await returnDelegatedTasks(tx, delegates, "closed", row.id)
          : [];
      return {
        result: toProject({
          row,
          myRole,
          ...(await pullRequestRulesOf(tx, row.id)),
        }),
        events:
          Object.keys(previous).length === 0
            ? []
            : [
                newEvent(
                  "project.updated",
                  me,
                  { type: "project", id: after.id },
                  { object: after, previous },
                  after.id,
                ),
                ...returned,
              ],
      };
    });
    if ("problem" in result) return problem(c, result.problem);
    return c.json(result, 200);
  });

  registerTeamRoute(
    app,
    [listProjectMembersRoute, listTeamMembersRoute],
    async (c) => {
      const auth = await authorizeVisit(c, db);
      if ("denied" in auth) return auth.denied;
      const { key } = c.req.valid("param");
      const { limit, cursor } = c.req.valid("query");
      const start = decodeCursor(cursor);
      if (!start.valid)
        return problem(c, "validation", { errors: start.errors });
      const lookup = await projectFor(
        db,
        auth.caller,
        projectKeyIs(key),
        "read",
      );
      if ("problem" in lookup) return problem(c, lookup.problem);
      const rows = await membersQuery(db)
        .where(
          and(
            eq(projectMember.projectId, lookup.found.row.id),
            start.after ? gt(projectMember.actorId, start.after) : undefined,
          ),
        )
        .orderBy(asc(projectMember.actorId))
        .limit(limit + 1);
      return c.json(
        pageOf(rows, limit, (row) => ({
          ...toProjectMember(row),
          workspaceRole: row.workspaceRole,
        })),
        200,
      );
    },
  );

  registerTeamRoute(
    app,
    [setProjectMemberRoute, setTeamMemberRoute],
    async (c) => {
      const auth = authorize(c, "tasks:write");
      if ("denied" in auth) return auth.denied;
      const { actor: me } = auth.caller;
      const { key, actorId } = c.req.valid("param");
      const { role } = c.req.valid("json");
      const { result } = await transactWithEvents<
        | ProjectRefusal
        | { problem: "actor-not-eligible" }
        | { member: ProjectMember; added: boolean }
      >(db, async (tx) => {
        const caller = await holdCallerRole(tx, auth.caller, [actorId]);
        const find = (held?: ProjectId[]) =>
          projectFor(tx, caller, projectKeyIs(key), "manage", held);
        const seen = await find();
        if ("problem" in seen) return { result: seen, events: [] };
        await lockTaskGraph(tx);
        const held = await holdMembership(
          tx,
          [seen.found.row.id],
          caller.actor.id,
        );
        const lookup = await find(held);
        if ("problem" in lookup) return { result: lookup, events: [] };
        const projectId = lookup.found.row.id;
        const [target] = await actorSummaries(tx).where(eq(actor.id, actorId));
        if (!target || target.kind === "system" || target.deactivatedAt) {
          return { result: { problem: "actor-not-eligible" }, events: [] };
        }
        const subject = { type: "project" as const, id: projectId };
        const [added] = await tx
          .insert(projectMember)
          .values({ projectId, actorId, role })
          .onConflictDoNothing()
          .returning();
        if (added) {
          const member = toProjectMember({ ...target, role });
          return {
            result: { member, added: true },
            events: [
              newEvent(
                "project.member_added",
                me,
                subject,
                { object: member },
                projectId,
              ),
              ...projectAccessChanged(me, target, { added: projectId }),
            ],
          };
        }
        const current = one(
          await tx
            .select({ role: projectMember.role })
            .from(projectMember)
            .where(memberKey(projectId, actorId))
            .for("update"),
        );
        const member = toProjectMember({ ...target, role });
        if (current.role === role) {
          return { result: { member, added: false }, events: [] };
        }
        await tx
          .update(projectMember)
          .set({ role })
          .where(memberKey(projectId, actorId));
        return {
          result: { member, added: false },
          events: [
            newEvent(
              "project.member_updated",
              me,
              subject,
              { object: member, previous: { role: current.role } },
              projectId,
            ),
          ],
        };
      });
      if ("problem" in result) return problem(c, result.problem);
      return result.added
        ? c.json(result.member, 201)
        : c.json(result.member, 200);
    },
  );

  registerTeamRoute(
    app,
    [removeProjectMemberRoute, removeTeamMemberRoute],
    async (c) => {
      const auth = authorize(c, "tasks:write");
      if ("denied" in auth) return auth.denied;
      const { actor: me } = auth.caller;
      const { key, actorId } = c.req.valid("param");
      const { result } = await transactWithEvents<ProjectRefusal | null>(
        db,
        async (tx) => {
          const caller = await holdCallerRole(tx, auth.caller, [actorId]);
          const need = actorId === me.id ? "read" : "manage";
          const find = (held?: ProjectId[]) =>
            projectFor(tx, caller, projectKeyIs(key), need, held);
          const seen = await find();
          if ("problem" in seen) return { result: seen, events: [] };
          await lockTaskGraph(tx);
          const held = await holdMembership(
            tx,
            [seen.found.row.id],
            caller.actor.id,
          );
          const lookup = await find(held);
          if ("problem" in lookup) return { result: lookup, events: [] };
          const projectId = lookup.found.row.id;
          const [removed] = await tx
            .delete(projectMember)
            .where(memberKey(projectId, actorId))
            .returning({ role: projectMember.role });
          if (!removed) return { result: { problem: "not-found" }, events: [] };
          const target = one(
            await actorSummaries(tx).where(eq(actor.id, actorId)),
          );
          const returned = await returnDelegatedTasks(
            tx,
            [target],
            "left",
            projectId,
          );
          return {
            result: null,
            events: [
              newEvent(
                "project.member_removed",
                me,
                { type: "project", id: projectId },
                { object: toProjectMember({ ...target, role: removed.role }) },
                projectId,
              ),
              ...projectAccessChanged(me, target, { removed: projectId }),
              ...returned,
            ],
          };
        },
      );
      if (result) return problem(c, result.problem);
      return c.body(null, 204);
    },
  );

  app.openapi(listJoinableTeamsRoute, async (c) => {
    const auth = authorizeSession(c, "read");
    if ("denied" in auth) return auth.denied;
    const { caller } = visiting(auth);
    const { limit, cursor } = c.req.valid("query");
    const start = decodeCursor(cursor);
    if (!start.valid) return problem(c, "validation", { errors: start.errors });
    const rows = await db
      .select({
        id: project.id,
        key: project.key,
        name: project.name,
        description: sql<
          string | null
        >`case when ${readsTeam(caller, project.id)} then ${project.description} end`,
        visibility: project.visibility,
      })
      .from(project)
      .where(
        and(
          joinsTeam(auth.caller),
          notInArray(
            project.id,
            db
              .select({ id: projectMember.projectId })
              .from(projectMember)
              .where(eq(projectMember.actorId, auth.user.id)),
          ),
          start.after
            ? gt(project.id, ProjectId.parse(start.after))
            : undefined,
        ),
      )
      .orderBy(asc(project.id))
      .limit(limit + 1);
    return c.json(
      pageOf(rows, limit, (row) => JoinableTeam.parse(row)),
      200,
    );
  });

  registerTeamRoute(app, [joinProjectRoute, joinTeamRoute], async (c) => {
    const auth = authorizeSession(c, "tasks:write");
    if ("denied" in auth) return auth.denied;
    const { user } = auth;
    const { key } = c.req.valid("param");
    const { result } = await transactWithEvents<ProjectRefusal | null>(
      db,
      async (tx) => {
        await holdCallerRole(tx, auth.caller);
        const active = await lockTeams(tx, projectKeyIs(key));
        if (!active.size)
          return { result: { problem: "not-found" }, events: [] };
        const [team] = await tx
          .select({
            id: project.id,
            joined: projectMember.role,
            mayJoin: joinsTeam(auth.caller),
          })
          .from(project)
          .leftJoin(
            projectMember,
            and(
              eq(projectMember.projectId, project.id),
              eq(projectMember.actorId, user.id),
            ),
          )
          .where(and(projectKeyIs(key), activeProject()));
        if (!team || !(team.joined || team.mayJoin)) {
          return { result: { problem: "not-found" }, events: [] };
        }
        if (team.joined) return { result: null, events: [] };
        const [added] = await tx
          .insert(projectMember)
          .values({ projectId: team.id, actorId: user.id, role: "member" })
          .onConflictDoNothing()
          .returning();
        if (!added) return { result: null, events: [] };
        const member = one(
          await membersQuery(tx).where(memberKey(team.id, user.id)),
        );
        return {
          result: null,
          events: [
            newEvent(
              "project.member_added",
              user,
              { type: "project", id: team.id },
              { object: toProjectMember(member) },
              team.id,
            ),
          ],
        };
      },
    );
    if (result) return problem(c, result.problem);
    return c.body(null, 204);
  });
}
