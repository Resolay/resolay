import {
  createAgentRoute,
  createLabelRoute,
  createOutcomeRoute,
  createOutcomeUpdateRoute,
  createProjectRoute,
  createTaskRoute,
  createViewRoute,
  listProjectsRoute,
  listStatusesRoute,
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
  const projects = await adminApi.requestAll(listProjectsRoute);
  if (projects.some((project) => project.key === sharedTeam.key)) return;

  const [person, agent, team] = await Promise.all([
    joinByInvite(adminApi, otherPerson),
    adminApi.request(createAgentRoute, { body: sharedAgent }),
    adminApi.request(createProjectRoute, {
      body: { ...sharedTeam, visibility: "public" },
    }),
  ]);

  const [, , { data: statuses }, personApi] = await Promise.all([
    adminApi.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: person.id },
      body: { role: "admin" },
    }),
    adminApi.request(setProjectMemberRoute, {
      params: { key: team.key, actorId: agent.id },
      body: { role: "member" },
    }),
    adminApi.request(listStatusesRoute, { params: { key: team.key } }),
    signedInApi({
      email: otherPerson.email,
      password: otherPerson.password,
    }),
  ]);
  await adminApi.request(removeProjectMemberRoute, {
    params: { key: team.key, actorId: adminId },
  });

  const startedId = statuses.find((status) => status.type === "started")?.id;
  const completedId = statuses.find(
    (status) => status.type === "completed",
  )?.id;
  const label = await personApi.request(createLabelRoute, {
    body: { projectId: team.id, name: sharedLabelName, color: "#64748b" },
  });

  const tasks = [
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

  await Promise.all([
    ...tasks.map((body) =>
      personApi.request(createTaskRoute, {
        body: { projectId: team.id, ...body },
      }),
    ),
    personApi
      .request(createOutcomeRoute, {
        body: { name: sharedOutcomeName, leadTeamId: team.id, teamIds: [] },
      })
      .then((outcome) =>
        personApi.request(createOutcomeUpdateRoute, {
          params: { id: outcome.id },
          body: { health: "onTrack", body: "Baseline checks are running." },
        }),
      ),
    personApi.request(createViewRoute, {
      body: {
        teamId: team.id,
        name: sharedViewName,
        shared: true,
        filter: [],
      },
    }),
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
