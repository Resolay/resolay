# Testing agents against a running server

Two scripts use a Resolay server the way an agent does, through the API and a webhook receiver:

- `scripts/agent-e2e.ts` runs the relay and fan-out examples with four agents.
- `scripts/agent-outage.ts` stops an agent's webhook receiver for a time, then checks that every event arrives after the receiver starts again.

CI runs both against the compose stack on one host, the outage test with a one-minute outage.

## Access contract

The server test suite keeps an access contract for every REST operation. Add an entry and a typed request fixture for each new operation. Type checking enforces coverage, and the test sends requests to verify credentials, scopes, actor restrictions, and administrative access through MCP. Run `pnpm --filter @resolay/server exec vitest run test/access-contract` from the repository root.

## Formal models

Run `pnpm formal` from the repository root to check bounded models of task handoffs, event ordering, task graphs, and inbox updates. See [the model guide](formal/README.md) for setup, invariants, and counterexamples.

## Agent end-to-end test across two hosts

The server host runs the compose stack. The agent host runs `scripts/agent-e2e.ts`, which acts for the people and the agents and receives the agents' webhooks. The two hosts connect across the public internet or a separate network.

### Prepare the hosts

- The server host needs Docker with the compose plugin and a checkout of this repository.
- The agent host needs Node.js at the version in `.nvmrc`, pnpm, and a checkout of this repository. Run `pnpm install` there.
- The agent host must reach the server host on TCP port 3000.
- The server host must reach the agent host on the receiver port, 4401 by default.
- The clocks of both hosts must agree within 5 minutes, for example through NTP. The receiver rejects a webhook whose timestamp is further off.

Plain `http` works on a private network when `RESOLAY_URL` on the agent host has the same origin as `RESOLAY_PUBLIC_URL` on the server host. The server compares the `Origin` of session requests with `RESOLAY_PUBLIC_URL`, and it sends webhooks over `http` only to hosts that `RESOLAY_EGRESS_ALLOW` lists.

### Run the test

1. On the server host, start the stack from the repository root:

   ```sh
   RESOLAY_PUBLIC_URL=http://resolay.example.test:3000 \
     RESOLAY_EGRESS_ALLOW=agent.example.test \
     scripts/agent-e2e-stack.sh up
   ```

   `RESOLAY_PUBLIC_URL` is the URL that the agent host uses for the server. `RESOLAY_EGRESS_ALLOW` names the agent host. The script removes any earlier stack of the test with its volume, starts a new one with generated secrets, and prints the server version, the setup token, and the command for the agent host. It pulls the image only when the server host does not have it, so set `AGENT_E2E_IMAGE` to the version tag under test.

   | Variable                 | Default                               | Meaning                                                                                                                                                          |
   | ------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | `AGENT_E2E_IMAGE`        | `ghcr.io/resolay/resolay:latest`      | The image to run, such as `ghcr.io/resolay/resolay:0.2.0`.                                                                                                       |
   | `AGENT_E2E_RECEIVER_URL` | `http://<RESOLAY_EGRESS_ALLOW>:4401/` | The receiver URL in the printed command, with the path `/`. Set it when `RESOLAY_EGRESS_ALLOW` is a list, a CIDR block, or an IPv6 address, or for another port. |
   | `RESOLAY_SETUP_TOKEN`    | generated                             | The setup token, at least 16 characters.                                                                                                                         |

2. On the agent host, run the printed command from the repository root. It has this form:

   ```sh
   RESOLAY_URL=http://resolay.example.test:3000 RESOLAY_SETUP_TOKEN=agent-e2e-… AGENT_E2E_RECEIVER_URL=http://agent.example.test:4401/ node --conditions=@resolay/source scripts/agent-e2e.ts
   ```

   The receiver listens on `0.0.0.0` at the port of `AGENT_E2E_RECEIVER_URL`. Behind NAT or a port forward, set `AGENT_E2E_RECEIVER_LISTEN` to the local port, to `host:port`, or to `[IPv6 address]:port`.

3. On the server host, save the server log and remove the stack with its volume:

   ```sh
   scripts/agent-e2e-stack.sh down | tee resolay-server.log
   ```

### Keep the output

The test passes when the agent host prints `agent end to end: passed` and exits with status 0. Keep these:

- The full output of the agent host, with every `ok:` line.
- The `delivery source addresses` line, which lists the addresses that webhook deliveries came from, and the next line, which lists the addresses that the server's host name resolves to on the agent host. On two hosts, neither line shows a loopback address.
- The server log that `down` prints. Its first line names the server version.

## Agent outage test

`scripts/agent-outage.ts` checks that an agent loses no event while its webhook receiver is down. It uses real time throughout and the server's normal retry schedule.

1. It runs setup, creates a project and an agent, and points the agent's webhook at its own receiver.
2. With the receiver up, it makes 3 changes and waits until their events arrive.
3. It stops the receiver for `AGENT_OUTAGE_SECONDS` and makes one change every `AGENT_OUTAGE_ACTIVITY_SECONDS` meanwhile.
4. It starts the receiver again on the same address and waits up to `AGENT_OUTAGE_RETRY_WAIT_SECONDS` for the server's retries.
5. When events are still missing, it calls `POST /api/v1/webhooks/{id}/replay` once, from the lowest missing seq.
6. It makes one last change, the marker, and waits up to 120 seconds for every event.

The changes rotate through three kinds, and each produces one event that the agent's webhook sends: an admin creates a task delegated to the agent (`task.delegated`), comments on that task (`comment.created`), and moves it to the started status (`task.updated`).

The test passes when all of these hold:

- In seq order, the deliveries form an unbroken `resolay-prev-seq` chain. The first delivery has `0`, and each later one names the seq of the delivery before it.
- The event of every change arrived, the marker included.
- Every delivered event is in the agent's `GET /api/v1/events` with the same `id`.
- The receiver was stopped for at least `AGENT_OUTAGE_SECONDS`.
- The receiver rejected no delivery. It checks the signature, and that `resolay-event-seq` equals the event's `seq`.

The server retries after 5 seconds, 5 minutes, and 30 minutes, each ±20%, so an event's fourth attempt comes about 35 minutes after the event. In a one-hour outage, events from about the last 35 minutes still have their third or fourth attempt ahead when the receiver is back, and it comes within the default retry wait of 45 minutes. Older events spent their fourth attempt during the outage, and their fifth comes 2 hours later, so the replay delivers them.

### Run it in GitHub Actions

The **Agent outage** workflow, [`.github/workflows/outage.yml`](.github/workflows/outage.yml), runs the test on demand against an image from the registry. It pulls the image and builds nothing. Start it from the Actions tab, or with `gh workflow run outage.yml -f image=ghcr.io/resolay/resolay:0.2.0`.

| Input            | Default                        | Meaning                                          |
| ---------------- | ------------------------------ | ------------------------------------------------ |
| `image`          | `ghcr.io/resolay/resolay:main` | The image to test.                               |
| `outage-seconds` | `3600`                         | How long the receiver stays stopped, in seconds. |

A one-hour run takes up to about 1 hour 50 minutes, and the job stops after 150 minutes, so `outage-seconds` above 5400 does not fit. The run uploads the artifact `agent-outage`, with `agent-outage-record.json` and `agent-outage-server.log`, whether the test passes or fails. GitHub keeps it for 90 days.

### Run it on your machine

You need Docker with the compose plugin, Node.js at the version in `.nvmrc`, and `pnpm install`. Run the script from any directory:

```sh
scripts/agent-outage.sh
```

The script starts the compose stack on `http://localhost:3000`, runs `scripts/agent-outage.ts` with its receiver on port 4401, and removes the stack. The server reaches the receiver at `host.docker.internal`.

| Variable                          | Default                          | Meaning                                                                                                    |
| --------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `AGENT_E2E_IMAGE`                 | `ghcr.io/resolay/resolay:latest` | The image to run.                                                                                          |
| `AGENT_OUTAGE_SECONDS`            | `3600`                           | How long the receiver stays stopped.                                                                       |
| `AGENT_OUTAGE_ACTIVITY_SECONDS`   | `30`                             | Seconds between changes during the outage.                                                                 |
| `AGENT_OUTAGE_RETRY_WAIT_SECONDS` | `2700`                           | How long to wait for retries after the receiver is back. The wait ends early once every event has arrived. |
| `AGENT_OUTAGE_RECORD`             | `agent-outage-record.json`       | Where to write the record, relative to the current directory.                                              |
| `AGENT_OUTAGE_SERVER_LOG`         | `agent-outage-server.log`        | Where to save the server log, relative to the current directory. The script also prints the log.           |

To run `scripts/agent-outage.ts` against a server that you started yourself, set `RESOLAY_URL`, `RESOLAY_SETUP_TOKEN`, `AGENT_OUTAGE_RECEIVER_URL`, and `AGENT_OUTAGE_RECORD`. `AGENT_OUTAGE_RECEIVER_LISTEN` sets the receiver's local address in the same forms as `AGENT_E2E_RECEIVER_LISTEN`, and `AGENT_OUTAGE_SERVER_VERSION` goes into the record. The server must list the receiver's host in `RESOLAY_EGRESS_ALLOW`.

### The CI smoke run

The `image` job in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `scripts/agent-outage.sh` with a 60-second outage, a change every 10 seconds, and a 30-second retry wait. The 5-minute retry cannot come within that wait, so the smoke run always goes through the replay. It checks the script and the replay path on every change, and it does not stand in for the one-hour run.

### The record

The script writes the record as JSON, whether the test passes or fails, and prints a summary. The `OutageRecord` type in [`scripts/agent-outage.ts`](scripts/agent-outage.ts) lists its fields. Three of them need a note:

- `chain` lists every delivered event in seq order. Its `arrivedBy` is `live` while the receiver was up, `replay` for an outage event that first arrived after the replay call at attempt 1, and `retry` for every other outage event.
- `attemptHistogram` counts outage events by the `resolay-delivery-attempt` of their first arrival. A replayed event starts again at attempt 1.
- `counts.duplicates` counts further copies of events that had already arrived, such as those that the replay sent again.

## Sign-in checklist against Authentik

`scripts/authentik-checklist.ts` runs the eight single sign-on checks against a real Authentik and a running Resolay instance, in a headless Chromium. It checks sign-in for a new person, a member and an admin, the refusals for an admin and the break-glass admin, linking from **Security & access**, password sign-in off, the break-glass sign-in link, and the same checks through the OpenID Connect preset.

### Prepare

- Node.js at the version in `.nvmrc`, `pnpm install`, and `pnpm --filter @resolay/web exec playwright install chromium`.
- Authentik 2025.10 or later with an OAuth2/OpenID provider (client type Confidential) and an application that uses it. The login flow may show the identification, password and consent stages. The script drives no other stage, such as a second factor or a captcha.
- Authentik sends `email_verified: false` by default. Add a scope mapping that sends `email_verified: true`, or set `AUTHENTIK_CHECKLIST_EMAIL_TRUST` to `always`.
- In Resolay: the break-glass admin, a second admin and a member, each with a password and an Authentik user with the same email. Password sign-in is on.
- In Authentik: two more users whose emails are in the allowed domain and who have no Resolay account. An account stays after the run, so use two new Authentik users for each run.
- Print the two redirect URIs and add both to the Authentik provider:

  ```sh
  AUTHENTIK_CHECKLIST_RESOLAY_URL=https://resolay.example.test \
    node --conditions=@resolay/source scripts/authentik-checklist.ts --print-redirect-uris
  ```

The script adds two identity providers to Resolay, `authentik-checklist` with the Authentik preset and `authentik-checklist-oidc` with the OpenID Connect preset, or updates them when they exist. Both get the email trust and the allowed domain from the variables.

### Variables

A command variable holds a JSON array of strings, for example `["kubectl","exec","-n","<namespace>","deploy/resolay","--","resolay-server","admin","break-glass"]`. The script runs it without a shell.

| Variable                                              | Required | Secret | Meaning                                                                                                                                                                              |
| ----------------------------------------------------- | -------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `AUTHENTIK_CHECKLIST_RESOLAY_URL`                     | yes      | no     | Public URL of the Resolay instance.                                                                                                                                                  |
| `AUTHENTIK_CHECKLIST_CF_ACCESS_CLIENT_ID`             | no       | yes    | Client ID of the service token, when an access proxy that takes a service token is in front of Resolay. It is sent as CF-Access-Client-Id. Set both service token values or neither. |
| `AUTHENTIK_CHECKLIST_CF_ACCESS_CLIENT_SECRET`         | no       | yes    | Client secret of that service token. It is sent as CF-Access-Client-Secret.                                                                                                          |
| `AUTHENTIK_CHECKLIST_AUTHENTIK_URL`                   | yes      | no     | Base URL of Authentik.                                                                                                                                                               |
| `AUTHENTIK_CHECKLIST_APPLICATION_SLUG`                | yes      | no     | Slug of the Authentik application that uses the OAuth2/OpenID provider.                                                                                                              |
| `AUTHENTIK_CHECKLIST_CLIENT_ID`                       | yes      | no     | Client ID of the Authentik provider.                                                                                                                                                 |
| `AUTHENTIK_CHECKLIST_CLIENT_SECRET`                   | yes      | yes    | Client secret of the Authentik provider.                                                                                                                                             |
| `AUTHENTIK_CHECKLIST_EMAIL_TRUST`                     | yes      | no     | Email trust of both checklist providers: claim or always.                                                                                                                            |
| `AUTHENTIK_CHECKLIST_JIT_DOMAIN`                      | yes      | no     | The one allowed email domain for just-in-time provisioning on both checklist providers.                                                                                              |
| `AUTHENTIK_CHECKLIST_BREAK_GLASS_EMAIL`               | yes      | no     | Email of the break-glass admin, in Resolay and in Authentik.                                                                                                                         |
| `AUTHENTIK_CHECKLIST_BREAK_GLASS_PASSWORD`            | yes      | yes    | Resolay password of the break-glass admin.                                                                                                                                           |
| `AUTHENTIK_CHECKLIST_BREAK_GLASS_TOTP_SECRET`         | no       | yes    | Base32 setup key for the break-glass admin. Required if the Resolay account has two-factor authentication on.                                                                        |
| `AUTHENTIK_CHECKLIST_BREAK_GLASS_AUTHENTIK_PASSWORD`  | yes      | yes    | Authentik password of the Authentik user with that email.                                                                                                                            |
| `AUTHENTIK_CHECKLIST_BREAK_GLASS_AUTHENTIK_LOGIN`     | no       | no     | Authentik username of that user. Defaults to the email.                                                                                                                              |
| `AUTHENTIK_CHECKLIST_SECOND_ADMIN_EMAIL`              | yes      | no     | Email of a second admin, in Resolay and in Authentik.                                                                                                                                |
| `AUTHENTIK_CHECKLIST_SECOND_ADMIN_PASSWORD`           | yes      | yes    | Resolay password of a second admin.                                                                                                                                                  |
| `AUTHENTIK_CHECKLIST_SECOND_ADMIN_TOTP_SECRET`        | no       | yes    | Base32 setup key for a second admin. Required if the Resolay account has two-factor authentication on.                                                                               |
| `AUTHENTIK_CHECKLIST_SECOND_ADMIN_AUTHENTIK_PASSWORD` | yes      | yes    | Authentik password of the Authentik user with that email.                                                                                                                            |
| `AUTHENTIK_CHECKLIST_SECOND_ADMIN_AUTHENTIK_LOGIN`    | no       | no     | Authentik username of that user. Defaults to the email.                                                                                                                              |
| `AUTHENTIK_CHECKLIST_MEMBER_EMAIL`                    | yes      | no     | Email of a member, in Resolay and in Authentik.                                                                                                                                      |
| `AUTHENTIK_CHECKLIST_MEMBER_PASSWORD`                 | yes      | yes    | Resolay password of a member.                                                                                                                                                        |
| `AUTHENTIK_CHECKLIST_MEMBER_TOTP_SECRET`              | no       | yes    | Base32 setup key for a member. Required if the Resolay account has two-factor authentication on.                                                                                     |
| `AUTHENTIK_CHECKLIST_MEMBER_AUTHENTIK_PASSWORD`       | yes      | yes    | Authentik password of the Authentik user with that email.                                                                                                                            |
| `AUTHENTIK_CHECKLIST_MEMBER_AUTHENTIK_LOGIN`          | no       | no     | Authentik username of that user. Defaults to the email.                                                                                                                              |
| `AUTHENTIK_CHECKLIST_NEW_PERSON_1_EMAIL`              | yes      | no     | Email of an Authentik user in JIT_DOMAIN with no Resolay account, for step 1.                                                                                                        |
| `AUTHENTIK_CHECKLIST_NEW_PERSON_1_AUTHENTIK_PASSWORD` | yes      | yes    | Authentik password of that user.                                                                                                                                                     |
| `AUTHENTIK_CHECKLIST_NEW_PERSON_1_AUTHENTIK_LOGIN`    | no       | no     | Authentik username of that user. Defaults to the email.                                                                                                                              |
| `AUTHENTIK_CHECKLIST_NEW_PERSON_2_EMAIL`              | yes      | no     | Email of an Authentik user in JIT_DOMAIN with no Resolay account, for step 8.                                                                                                        |
| `AUTHENTIK_CHECKLIST_NEW_PERSON_2_AUTHENTIK_PASSWORD` | yes      | yes    | Authentik password of that user.                                                                                                                                                     |
| `AUTHENTIK_CHECKLIST_NEW_PERSON_2_AUTHENTIK_LOGIN`    | no       | no     | Authentik username of that user. Defaults to the email.                                                                                                                              |
| `AUTHENTIK_CHECKLIST_BREAK_GLASS_COMMAND`             | yes      | no     | JSON array of strings: the command that runs resolay-server admin break-glass in the server. The checklist appends --email and the break-glass email.                                |
| `AUTHENTIK_CHECKLIST_VERSION_COMMAND`                 | no       | no     | JSON array of strings: a command that prints what resolay-server version prints.                                                                                                     |
| `AUTHENTIK_CHECKLIST_RESTART_COUNT_COMMAND`           | no       | no     | JSON array of strings: a command that prints the restart count of the server pod, or several counts separated by spaces.                                                             |
| `AUTHENTIK_CHECKLIST_OUTPUT_DIR`                      | no       | no     | Directory for the report. Defaults to authentik-checklist-report in the current directory.                                                                                           |

The script sends the two service token values only with requests to `AUTHENTIK_CHECKLIST_RESOLAY_URL`, never to Authentik, and it follows no redirect of an API request. It types an Authentik login only on a page at the origin of `AUTHENTIK_CHECKLIST_AUTHENTIK_URL`, and a Resolay password only on a page at the origin of `AUTHENTIK_CHECKLIST_RESOLAY_URL`. Without `AUTHENTIK_CHECKLIST_RESTART_COUNT_COMMAND`, step 7 is reported as `not-run`, because its restart check did not run. Without `AUTHENTIK_CHECKLIST_VERSION_COMMAND`, the report says `not recorded` for the version.

### Run

Set the variables, then run the script from the repository root:

```sh
node --conditions=@resolay/source scripts/authentik-checklist.ts
```

A missing or malformed variable ends the run before anything starts, with exit code 2 and the names of the variables to fix. The five emails must name five different people. The script also refuses to start while `DEBUG`, `PWDEBUG` or `NODE_DEBUG` is set, because their debug output prints passwords and the sign-in link.

Before step 1, the script checks that the instance answers, that password sign-in is on, that the three accounts sign in with their passwords and have the right roles, that the two new people have no account and no pending invite, and that the second admin and the member have no identity at the two checklist providers. When Resolay asks for an authentication code, the script generates one from the account's setup key. If the key is missing, preflight names the variable to set. The script waits for a fresh 30-second time step before submitting another code for the same account, and the first code of a run can also take up to about 30 seconds. If Resolay refuses a code, two-factor sign-in stops for that account for the rest of the run. When preflight fails, every step is reported as `not-run` with the reason.

Step 6 turns password sign-in off only when step 5 passed, so that an admin is known to sign in through single sign-on. Otherwise steps 6 and 7 are `not-run`.

### The report

The script writes `authentik-checklist.json` and `authentik-checklist.md` to the output directory, whether the steps pass or fail, and prints one line for each step. Each step is `pass`, `fail` or `not-run`, with the time it ended and, unless it passed, the first check that did not pass. The Markdown file has the table **Step | Date | Instance version | Result**, then every check, then what was restored. The exit code is 0 only when all eight steps pass, everything was restored and nothing interrupted the run, and 1 otherwise. The Markdown file marks what could not be restored with `NOT RESTORED`.

No password, two-factor setup key or authentication code, client secret, service token value, sign-in link or command output goes to the report or the terminal.

### What the run restores

At the end, also when a step fails, the script:

- sets password sign-in back to what it was before the run;
- unlinks the member's identities at the two checklist providers and unlinks the second admin's identities there only if password sign-in is confirmed back on;
- signs out its own API sessions.

It keeps the two identity providers, so their redirect URIs stay valid, and the accounts of the two new people, because no API removes an account. An admin can suspend them under **Settings > Administration > Members**.

Ctrl+C, `SIGTERM` and `SIGHUP` stop the steps and a running command, and the script restores before it exits with code 1. Wait for it: it can take half a minute. Once the run has started to turn password sign-in off, the restore always writes the earlier value again, also when it cannot read the current one. When the request that turns it off got no answer from Resolay confirming it within 30 seconds, the restore still writes the earlier value, but the report says `NOT RESTORED`, because that request may still arrive. Check **Settings > Administration > Security** then. While password sign-in is not confirmed back on, the restore keeps the second admin's identities at the checklist providers, so that admin can still sign in, and the report lists them as kept. Unlink them under **Settings > Security & access** once password sign-in is on. A closed terminal or pipe does not stop the restore: only the progress lines are lost. If the process is killed outright, or the report says `NOT RESTORED`, sign in with a break-glass sign-in link and turn **Password sign-in** on under **Settings > Administration > Security**.

### The CI run

`apps/web/e2e/authentik-checklist.spec.ts` runs the script in the `e2e` job against a server it starts, a local identity provider whose login pages have Authentik's stages and field names, and a proxy that admits only requests with the service token values. It checks a run where every step passes, runs where a step fails, an interrupted run, a failed break-glass command, a redirected API request, and failed preflights.

## Upgrade test

`scripts/upgrade-test.sh` upgrades from earlier releases to the image built from a commit. `node scripts/upgrade-start-points.ts` lists the start points: the newest patch of each minor release that the commit descends from, without a release tagged on the commit itself. With `GITHUB_REPOSITORY` and `GITHUB_TOKEN` set, a tag counts only when its GitHub release is published, because a failed release leaves a tag without an image. For each start point the script:

1. Pulls the release's image, starts it with the compose stack on an empty database, checks that it reports the release's version, and runs `scripts/upgrade-seed.ts`. The seed reads the server's OpenAPI document and seeds each section, then writes a manifest: the credentials, what each caller reads back, and the event log. A section may be skipped only when the start point, `UPGRADE_START_POINT`, is older than the release that first offers the section's routes. Otherwise a missing route fails the seed.
2. Stops the server, inserts two identities of one person at one identity provider with the SQL that `scripts/upgrade-identity-fixture.ts` prints, and dumps the database with `pg_dump -Fc`.
3. Removes the stack and restores the dump as [Backup and restore](https://docs.resolay.com/operating/backup-and-restore#restore) does, with the commands of its steps 2, 3, 4, 6 and 10: `resolay` must be the only database of that name, the dump goes into `resolay_restore` with `pg_restore --exit-on-error --single-transaction`, one transaction renames it into place, and `resolay_before_restore` is dropped after the check passes.
4. Starts the image under test on the restored database with the same `RESOLAY_SECRET_KEY`, checks the container's image ID and version, and waits until `/readyz` answers `ready`. For start points before the identity migration, it then reads from the database that the migration marked only the later of the two identities; for 0.3.0, the fixture writes those flags before the dump and the test verifies they are preserved. It also and opens the identity provider's sealed client secret with the server's own code and the same key.
5. Runs `scripts/upgrade-check.ts` with the manifest. Each caller signs in with its seeded credential and reads every seeded record back with the same values; a field that the release did not return may be new. Both seeded identities are still linked, and unlinking the earlier one leaves the later one. The pending invitation token resolves to its seeded preview. A task is created in each project with the next identifier and read back with its event. A hand-off and comments are written, one of them with the seeded personal access token, and read back with their events. Each webhook delivers the hand-off and admin comment signed with its seeded secret, each chat integration posts its ping to its sealed URL, and the event log continues from the seeded events without a gap.

Each run uses its own compose project and removes only what it created. Docker picks the server's port on the loopback interface, and both servers keep `http://localhost:3000` as their `RESOLAY_PUBLIC_URL`. In GitHub Actions the image under test must have the ID that the build step reported, `UPGRADE_IMAGE_UNDER_TEST_ID`, and the script also removes projects that an earlier attempt of the same run left behind.

The `image` job in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs it on every change and in every release run. A commit that descends from no published release passes with a notice. In CI, the run fails when any published release's tag is missing from the history merged into the commit, even when other start points remain, because the test would then skip that release. A pull request is tested as merged into `main`, so it has every tag. A branch that is tested on its own and is behind `main` must merge `main` first, and a checkout needs the full history and the tags.

To run it on your machine, build the image, give it a local name, and sign in to `ghcr.io` so that Docker can pull the release images. Arguments replace the computed start points:

```sh
docker build --file docker/Dockerfile --tag resolay-upgrade:under-test .
UPGRADE_IMAGE_UNDER_TEST=resolay-upgrade:under-test bash scripts/upgrade-test.sh 0.2.0
```

The seed and the check also run against servers that you start yourself. Set `RESOLAY_URL`, `UPGRADE_RECEIVER_URL`, and `UPGRADE_MANIFEST` for both and `RESOLAY_SETUP_TOKEN` for the seed. `UPGRADE_RECEIVER_LISTEN` sets the receiver's local address in the same forms as `AGENT_E2E_RECEIVER_LISTEN`. The server must list the receiver's host in `RESOLAY_EGRESS_ALLOW`, and both servers need the same `RESOLAY_PUBLIC_URL`. When `RESOLAY_URL` differs from it, set `RESOLAY_PUBLIC_URL` for the scripts too, so that their requests carry the origin the server expects. Set `UPGRADE_START_POINT` to the seeded release's version for both; without it every section must run.

Between the seed and the dump, insert the two identities that the check expects. The script prints one SQL statement for the seeded database, built from the manifest:

```sh
set -o pipefail
UPGRADE_MANIFEST=manifest.json node --conditions=@resolay/source scripts/upgrade-identity-fixture.ts \
  | docker compose --file docker/compose.yaml exec -T db psql --set ON_ERROR_STOP=1 -U resolay -d resolay
```

The order is: seed, stop the server, this insert, dump, restore, start the new server, check.

## Web end-to-end tests in Docker Compose

`scripts/e2e-compose.sh` runs the Playwright tests of `apps/web/e2e` in containers. You need Docker Engine with Compose v2, bash 3.2 or later, and a checkout of this repository. The `/bin/bash` of macOS works. You need no Node.js, pnpm, browser or Postgres on the host.

```sh
pnpm e2e:compose
```

Without pnpm, run `scripts/e2e-compose.sh`. Arguments go to Playwright, as with `pnpm e2e`:

```sh
scripts/e2e-compose.sh inbox
scripts/e2e-compose.sh --grep "archives a notification"
```

The script builds an image from `docker/e2e.Dockerfile` with the installed dependencies, the built app and Chromium, then starts two containers from `docker/compose.e2e.yaml`:

- `postgres` runs the official `postgres:18` image.
- `runner` runs `pnpm --filter @resolay/web e2e` as the user `node`. Each server that the tests start gets a new database on `postgres`, and the tests drop it when they stop that server.

The stack publishes no port on the host. It does not use the host's PID, IPC or network namespace, privileged mode, added capabilities, the Docker socket, or any directory of the host.

### Variables

| Variable                      | Default                        | Meaning                                                                                                                |
| ----------------------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `RESOLAY_E2E_OUTPUT_DIR`      | `e2e-compose-output/<project>` | Where the run saves its files. The path must not exist yet. The default is in the repository root, and Git ignores it. |
| `RESOLAY_E2E_POSTGRES_CPUS`   | `1`                            | CPU limit of `postgres`. Fractions such as `1.5` work.                                                                 |
| `RESOLAY_E2E_POSTGRES_MEMORY` | `1g`                           | Memory limit of `postgres`.                                                                                            |
| `RESOLAY_E2E_POSTGRES_PIDS`   | `256`                          | Highest number of processes and threads in `postgres`.                                                                 |
| `RESOLAY_E2E_RUNNER_CPUS`     | `2`                            | CPU limit of `runner`.                                                                                                 |
| `RESOLAY_E2E_RUNNER_MEMORY`   | `4g`                           | Memory limit of `runner`. The memory that `/dev/shm` uses counts.                                                      |
| `RESOLAY_E2E_RUNNER_PIDS`     | `1024`                         | Highest number of processes and threads in `runner`.                                                                   |
| `RESOLAY_E2E_RUNNER_SHM`      | `1g`                           | Size of `/dev/shm` in `runner`, which Chromium uses.                                                                   |

Docker refuses a CPU limit above the number of CPUs of the host.

Each run creates its output directory itself, along with any missing parent directories. If `RESOLAY_E2E_OUTPUT_DIR` already exists, even as an empty directory, the script changes nothing in it and exits with 2 before it builds anything. Name a new directory for every run, or delete the old one first. When several runs start with the same path, one of them creates it and the others exit with 2.

### Output

Each run has its own Compose project, `resolay-e2e-<12 hexadecimal digits>`, and its own image tag, `resolay-e2e-runner:<the same digits>`. The first line that the script prints names the project and the output directory. The run saves these files there, whether it passes, fails, or is interrupted:

| File               | Content                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `project`          | The name of the Compose project.                                                           |
| `build.log`        | The output of the image build.                                                             |
| `postgres.log`     | The log of `postgres`.                                                                     |
| `runner.log`       | The log of `runner`, which is the output of Playwright and of the servers the tests start. |
| `runner-exit-code` | The exit code of `runner`. The file is missing when the runner never started.              |
| `test-results/`    | Playwright's `test-results` folder, with the traces of the failed tests.                   |
| `web-dist/`        | The built web app that the tests used, which holds nothing secret.                         |
| `leftovers`        | What the cleanup could not remove. The file is missing after a complete cleanup.           |

The script tries up to three times to save each file and folder. It names each one that is still missing or incomplete on stderr, and goes on with the cleanup. A run that would have exited with 0 then exits with 1. Any other exit code stays. Two cases count as complete: a failed image build has no files of `runner`, and a run in which Playwright wrote no `test-results`, as with `--list`, has no such folder.

A trace of a test that signs in through the form holds the passphrase it typed. Before you share the files, check them with `node apps/web/scripts/failure-artifacts.ts --public <directory>/web-dist <directory>`. It needs Node.js at the version in `.nvmrc`.

### Cleanup

When the run ends, also after a failed build, Ctrl+C or `SIGTERM`, the script saves the files, then removes the two containers, the project's network, the volume with the database files, and the run's image. Then it lists the containers, volumes and networks that carry the project's label and the run's image. If any is left, it prints them and exits with a code other than 0. Docker's build cache and the `postgres:18` image stay, so the next run starts faster.

The cleanup takes up to about 30 seconds. The script ignores `SIGINT` and `SIGTERM` during the cleanup. A second Ctrl+C in a terminal also reaches the Docker command that the cleanup is running and can cancel it, so the script runs each step of the cleanup up to three times, until the files are saved and nothing of the run is left. After a Ctrl+C during the image build, `build.log` can lack its last lines.

If the script is killed outright, or Ctrl+C cancels one step three times, remove the run by the project name in the first line of its output:

```sh
docker compose --project-name resolay-e2e-0123456789ab --file docker/compose.e2e.yaml down --volumes --remove-orphans
docker image rm resolay-e2e-runner:0123456789ab
```

### Exit codes

| Code  | Meaning                                                                                                                           |
| ----- | --------------------------------------------------------------------------------------------------------------------------------- |
| `0`   | Every test passed, the files are saved and the cleanup left nothing.                                                              |
| `1`   | A test failed, which is Playwright's exit code, or every test passed but a file could not be saved or the cleanup left something. |
| `2`   | `docker compose` is not available, or the output directory already exists or cannot be created.                                   |
| `130` | The script received `SIGINT`, as from Ctrl+C.                                                                                     |
| `143` | The script received `SIGTERM`.                                                                                                    |

Any other code is the exit code of `runner`, or of the image build when that failed.

### Several runs at once

Runs on one Docker host share nothing but the build cache: each has its own project, network, volume, image tag and, by default, output directory. Give each run its own `RESOLAY_E2E_OUTPUT_DIR` when you set it. The limits apply to each run separately.

### The CI run

The `e2e (compose)` job in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs `scripts/e2e-compose-proof.sh` on a GitHub-hosted runner, with limits that differ from the defaults. It starts each run in a process group of its own and checks these runs:

- Under bash 3.2 and a `docker` command that does nothing, the script exits with 0 when it gets no arguments, and with 130 after `SIGINT` and its cleanup.
- A run whose image build fails exits with a code other than 0, saves `build.log`, and leaves nothing.
- Two runs at once have different projects and their own output directories. One runs a test that always fails and exits with 1. The other receives `SIGTERM` while the full suite runs and exits with 143. Both save their files, the built web app included, and leave nothing.
- A run without the job's limits has the default limits that `docker compose config` reads from `docker/compose.e2e.yaml`. Its process group receives `SIGINT` while the tests run, as from Ctrl+C in a terminal, and again during the cleanup. The run exits with 130, saves its files, and leaves nothing.
- A run of the full suite passes. While it runs, `docker inspect` shows the job's limits on both containers, no host namespace, no privileged mode, no added capability and no bind mount. Inside `runner`, PID 1 is Docker's init, the processes of the host are not visible, no Postgres runs, and the cgroup files `cpu.max`, `memory.max` and `pids.max` hold the job's limits. It saves its files, `test-results` and the built web app included.

The job uploads the output directories without `web-dist` as the artifact `e2e-compose`, kept for 14 days. Before that it runs the same check for key material as the `e2e` job, and leaves out a `test-results` folder that fails it.
