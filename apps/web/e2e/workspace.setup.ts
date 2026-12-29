import {
  createAgentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listAgentsRoute,
  listLabelsRoute,
  listOutcomesRoute,
  listOutcomeUpdatesRoute,
  listProjectsRoute,
  listStatusesRoute,
  listTasksRoute,
  listUsersRoute,
  listViewsRoute,
  meRoute,
  removeProjectMemberRoute,
  setProjectMemberRoute,
} from "@resolay/schema";
import { type Client, isProblem } from "@resolay/sdk";
import { signedInApi } from "./api.ts";
import { resetTwoFactorFromTheShell } from "./break-glass.ts";
import { admin, workspaceSetupLock } from "./instance.ts";
import { passphrases } from "./passphrases.ts";
import { ensureWorkspace, joinByInvite, type Person } from "./people.ts";
import { expect, test as setup } from "./test.ts";

setup.describe.configure({ lock: workspaceSetupLock });

const otherPerson: Person = {
  displayName: "Zora Vance",
  handle: "zora-vance",
  email: "zora-vance@example.test",
  password: passphrases.invitee,
  role: "member",
};

const sharedTeam = { key: "ZZO", name: "Zeta Ops" };
const sharedAgent = { displayName: "00 Anchor", handle: "anchor-bot" };
const sharedLabelName = "00 Ops";
const sharedOutcomeName = "00 Baseline Rollout";
const sharedViewName = "Zzz Baseline View";

async function signInWithPassword(): Promise<Client | null> {
  try {
    return await signedInApi(admin);
  } catch (error) {
    if (isProblem(error, "totp-required")) return null;
    throw error;
  }
}

async function seedOtherPeopleWork(adminApi: Client, adminId: string) {
  const [projects, users, agents] = await Promise.all([
    adminApi.requestAll(listProjectsRoute),
    adminApi.requestAll(listUsersRoute, { query: { limit: 200 } }),
    adminApi.requestAll(listAgentsRoute, { query: { limit: 200 } }),
  ]);

  const person =
    users.find((user) => user.email === otherPerson.email) ??
    (await joinByInvite(adminApi, otherPerson));
  const agent =
    agents.find((listed) => listed.handle === sharedAgent.handle) ??
    (await adminApi.request(createAgentRoute, { body: sharedAgent }));

  let team = projects.find((project) => project.key === sharedTeam.key);
  if (!team) {
    team = await adminApi.request(createProjectRoute, {
      body: { ...sharedTeam, visibility: "public" },
    });
    await Promise.all([
      adminApi.request(setProjectMemberRoute, {
        params: { key: team.key, actorId: person.id },
        body: { role: "admin" },
      }),
      adminApi.request(setProjectMemberRoute, {
        params: { key: team.key, actorId: agent.id },
        body: { role: "member" },
      }),
    ]);
    await adminApi.request(removeProjectMemberRoute, {
      params: { key: team.key, actorId: adminId },
    });
  }

  const [{ data: statuses }, { data: labels }, tasks, outcomes, views] =
    await Promise.all([
      adminApi.request(listStatusesRoute, { params: { key: team.key } }),
      adminApi.request(listLabelsRoute, { query: { project: team.key } }),
      adminApi.requestAll(listTasksRoute, {
        query: { project: team.key, limit: 50 },
      }),
      adminApi.requestAll(listOutcomesRoute, { query: { limit: 200 } }),
      adminApi.requestAll(listViewsRoute, { query: { team: team.key } }),
    ]);

  const existingLabel = labels.find(
    (listed) => listed.name === sharedLabelName,
  );
  const existingOutcome = outcomes.find(
    (listed) => listed.name === sharedOutcomeName,
  );
  const existingView = views.find((view) => view.name === sharedViewName);
  const existingTitles = new Set(tasks.map((task) => task.title));
  const wantedTitles = [
    "00 Verify relay logs",
    "Zzz Archive old telemetry",
    "Zzz Close previous quarter",
    "00 Review shared runbook",
  ];
  const hasAllTasks = wantedTitles.every((title) => existingTitles.has(title));
  const hasUpdate = existingOutcome
    ? (
        await adminApi.request(listOutcomeUpdatesRoute, {
          params: { id: existingOutcome.id },
          query: { limit: 1 },
        })
      ).data.length > 0
    : false;
  if (
    existingLabel &&
    existingOutcome &&
    hasUpdate &&
    existingView &&
    hasAllTasks
  )
    return;

  const personApi = await signedInApi({
    email: otherPerson.email,
    password: otherPerson.password,
  });

  const startedId = statuses.find((status) => status.type === "started")?.id;
  const completedId = statuses.find(
    (status) => status.type === "completed",
  )?.id;
  const label =
    existingLabel ??
    (await personApi.request(createLabelRoute, {
      body: { projectId: team.id, name: sharedLabelName, color: "#64748b" },
    }));

  const wantedTasks = [
    {
      title: "00 Verify relay logs",
      statusId: startedId,
      assigneeId: agent.id,
      labelIds: [label.id],
    },
    {
      title: "Zzz Archive old telemetry",
      statusId: startedId,
      assigneeId: agent.id,
    },
    {
      title: "Zzz Close previous quarter",
      statusId: completedId,
      assigneeId: agent.id,
    },
    {
      title: "00 Review shared runbook",
      statusId: startedId,
      assigneeId: person.id,
      labelIds: [label.id],
    },
  ];
  const missingTasks = wantedTasks.filter(
    (wanted) => !existingTitles.has(wanted.title),
  );

  const ensureOutcome = async () => {
    const outcome =
      existingOutcome ??
      (await personApi.request(createOutcomeRoute, {
        body: { name: sharedOutcomeName, leadTeamId: team.id, teamIds: [] },
      }));
    if (!hasUpdate) {
      await personApi.request(createOutcomeUpdateRoute, {
        params: { id: outcome.id },
        body: { health: "onTrack", body: "Baseline checks are running." },
      });
    }
  };

  const ensureView = async () => {
    if (existingView) return;
    await personApi.request(createViewRoute, {
      body: {
        teamId: team.id,
        name: sharedViewName,
        shared: true,
        filter: [],
      },
    });
  };

  await Promise.all([
    ...missingTasks.map((body) =>
      personApi.request(createTaskRoute, {
        body: { projectId: team.id, ...body },
      }),
    ),
    ensureOutcome(),
    ensureView(),
  ]);
}

setup(
  "the workspace and its first admin exist, set up here unless the first-run tests did it, and the admin signs in with the password alone",
  async () => {
    await ensureWorkspace();
    let adminApi = await signInWithPassword();
    if (!adminApi) {
      await resetTwoFactorFromTheShell(admin.email);
      adminApi = await signedInApi(admin);
    }
    const me = await adminApi.request(meRoute);
    expect(me).toMatchObject({ email: admin.email, role: "admin" });
    await seedOtherPeopleWork(adminApi, me.id);
  },
);
