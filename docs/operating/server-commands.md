# Server commands

`resolay-server` is the entry point of the image. With Docker Compose, run a command in the running container with `docker compose exec resolay` in front, from the `docker` directory.

| Command                  | Effect                                                         |
| ------------------------ | -------------------------------------------------------------- |
| `resolay-server serve`   | Runs the server. The image runs this command when it starts.   |
| `resolay-server version` | Prints the version. It needs no configuration and no database. |

## Admin commands

The `admin` commands read the same [configuration](../install/configuration.md) as the server and connect to the database directly. Each one except `rotate-vapid-key` and `mark-restored` writes an [audit entry](audit-log.md).

| Command                                            | Effect                                                                                                                                                                                          |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolay-server admin create --email E --handle H` | Creates a workspace owner. Before setup, creates the workspace and its break-glass admin.                                                                                                       |
| `resolay-server admin reset-password --email E`    | Sets a new password, ends the user's sessions and known browser cookies, revokes their personal access tokens, and ends the app connections they approved, those that act as an agent included. |
| `resolay-server admin reset-totp --email E`        | Turns off the user's two-factor authentication and deletes their recovery codes.                                                                                                                |
| `resolay-server admin break-glass --email E`       | Prints a one-time sign-in link for the active admin E, and says so when E is not a workspace owner. See [Break-glass](../sign-in/break-glass.md).                                               |
| `resolay-server admin transfer-break-glass --to E` | Makes another user with a password the break-glass admin and a workspace owner, in place of the current one.                                                                                    |
| `resolay-server admin deactivate --email E`        | Deactivates a user, the break-glass admin included, and ends their access and the app connections they approved, those that act as an agent included.                                           |
| `resolay-server admin rotate-vapid-key`            | Replaces the Web Push key pair and deletes every push subscription.                                                                                                                             |
| `resolay-server admin mark-restored`               | Makes the server refuse planning changes that were prepared before a [database restore](backup-and-restore.md#restore).                                                                         |

`create` and `reset-password` print a generated password, or read one from stdin with `--password-stdin`. `create` also takes `--display-name`, which defaults to the handle. Before setup it takes `--workspace-name`, which defaults to `Resolay`.

`deactivate` refuses the last active workspace owner. Make another person an owner first: change their role under **Members** in the settings, run `transfer-break-glass` for a person who has a password and no linked identity, or run `create` for a new owner. The command waits for writes by active owners that are under way. Run it again when it refuses although another owner was just made.
