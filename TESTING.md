# Testing agents against a running server

Two scripts use a Resolay server the way an agent does, through the API and a webhook receiver:

- `scripts/agent-e2e.ts` runs the relay and fan-out examples with four agents.
- `scripts/agent-outage.ts` stops an agent's webhook receiver for a time, then checks that every event arrives after the receiver starts again.

CI runs both against the compose stack on one host, the outage test with a one-minute outage.

## Agent end-to-end test across two hosts

The server host runs the compose stack. The agent host runs `scripts/agent-e2e.ts`, which acts for the people and the agents and receives the agents' webhooks. The two hosts connect across the public internet or a separate network.

### Prepare the hosts

- The server host needs Docker with the compose plugin and a checkout of this repository.
- The agent host needs Node.js at the version in `.nvmrc`, pnpm, and a checkout of this repository. Run `pnpm install` there.
- The agent host must reach the server host on TCP port 3000.
- The server host must reach the agent host on the receiver port, 4401 by default.

Plain `http` works on a private network when `RESOLAY_URL` on the agent host has the same origin as `RESOLAY_PUBLIC_URL` on the server host. The server compares the `Origin` of session requests with `RESOLAY_PUBLIC_URL`, and it sends webhooks over `http` only to hosts that `RESOLAY_EGRESS_ALLOW` lists.

### Run the test

1. On the server host, start the stack from the repository root:

   ```sh
   RESOLAY_PUBLIC_URL=http://resolay.example.test:3000 \
     RESOLAY_EGRESS_ALLOW=agent.example.test \
     scripts/agent-e2e-stack.sh up
   ```

   `RESOLAY_PUBLIC_URL` is the URL that the agent host uses for the server. `RESOLAY_EGRESS_ALLOW` names the agent host. The script removes any earlier stack of the test with its volume, starts a new one with generated secrets, and prints the server version, the setup token, and the command for the agent host. If the server host does not have the image yet, pull it first with `docker pull`.

   | Variable                 | Default                               | Meaning                                                                                                                                       |
   | ------------------------ | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
   | `AGENT_E2E_IMAGE`        | `ghcr.io/resolay/resolay:latest`      | The image to run.                                                                                                                             |
   | `AGENT_E2E_RECEIVER_URL` | `http://<RESOLAY_EGRESS_ALLOW>:4401/` | The receiver URL in the printed command. Set it when `RESOLAY_EGRESS_ALLOW` is a list, a CIDR block, or an IPv6 address, or for another port. |
   | `RESOLAY_SETUP_TOKEN`    | generated                             | The setup token, at least 16 characters.                                                                                                      |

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
- The receiver was stopped for at least `AGENT_OUTAGE_SECONDS`, and no delivery arrived meanwhile.
- The receiver rejected no delivery. It checks the signature, and that `resolay-event-seq` equals the event's `seq`.

The server retries after 5 seconds, 5 minutes, and 30 minutes, each ±20%, so an event's fourth attempt comes about 35 minutes after the event. In a one-hour outage, events from about the last 35 minutes still have their third or fourth attempt ahead when the receiver is back, and it comes within the default retry wait of 45 minutes. Older events spent their fourth attempt during the outage, and their fifth comes 2 hours later, so the replay delivers them.

### Run it in GitHub Actions

The **Agent outage** workflow, [`.github/workflows/outage.yml`](.github/workflows/outage.yml), runs the test on demand against an image from the registry. It pulls the image and builds nothing. Start it from the Actions tab, or with `gh workflow run outage.yml -f image=ghcr.io/resolay/resolay:0.2.0`.

| Input            | Default                        | Meaning                                          |
| ---------------- | ------------------------------ | ------------------------------------------------ |
| `image`          | `ghcr.io/resolay/resolay:main` | The image to test.                               |
| `outage-seconds` | `3600`                         | How long the receiver stays stopped, in seconds. |

A one-hour run takes up to about 1 hour 50 minutes, and the job stops after 150 minutes. The run uploads the artifact `agent-outage`, with `agent-outage-record.json` and `agent-outage-server.log`, whether the test passes or fails. GitHub keeps it for 90 days.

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

The script writes the record as JSON, whether the test passes or fails, and prints a summary.

| Field                                                                             | Meaning                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `passed`                                                                          | `true` when `problems` is empty. The script exits with status 1 otherwise.                                                                                                                                                                                |
| `problems`                                                                        | One sentence for each failed check, and the error that stopped the run, if any.                                                                                                                                                                           |
| `serverVersion`                                                                   | The output of `resolay-server version`, or `null`.                                                                                                                                                                                                        |
| `startedAt`, `receiverStoppedAt`, `receiverRestartedAt`, `replayAt`, `finishedAt` | UTC times. `replayAt` is `null` when no replay was needed.                                                                                                                                                                                                |
| `outage`                                                                          | `requestedSeconds`, and `measuredSeconds` from the receiver's stop to its restart.                                                                                                                                                                        |
| `activityIntervalSeconds`, `retryWaitSeconds`                                     | The settings of the run.                                                                                                                                                                                                                                  |
| `counts`                                                                          | Changes per phase in `produced` (`before`, `outage`, and `marker`), events `expected` and `delivered`, `duplicates`, and `rejected` deliveries. A duplicate is another copy of an event that had already arrived, such as one that the replay sent again. |
| `baselineSeq`                                                                     | The highest seq delivered before the receiver stopped.                                                                                                                                                                                                    |
| `markerSeq`                                                                       | The seq of the marker's event.                                                                                                                                                                                                                            |
| `arrivals`                                                                        | Outage events by how they first arrived: `retry` before the replay call, `replay` after it.                                                                                                                                                               |
| `attemptHistogram`                                                                | Outage events by the `resolay-delivery-attempt` of their first arrival. A replayed event starts again at attempt 1.                                                                                                                                       |
| `replay`                                                                          | The `fromSeq` and `queued` of the replay call, or `null`.                                                                                                                                                                                                 |
| `actions`                                                                         | Every change, with its `kind`, `phase`, task `identifier`, time, and the `seq` of its event.                                                                                                                                                              |
| `chain`                                                                           | Every delivered event in seq order, with `seq`, `prevSeq`, `attempt`, `type`, `receivedAt`, and `arrivedBy`: `live` while the receiver was up, `retry`, or `replay`.                                                                                      |
