# GitHub

A Resolay server connects to GitHub through a GitHub App of its own. A workspace owner creates the app from the web app, and Resolay fills in its settings. The app can only read, so Resolay changes nothing in a repository.

The connection lists the repositories that the app is installed on. [Linking a pull request to a task](../guide/tasks.md) by its address works without a connection.

## Before you start

- You are a workspace owner and signed in to Resolay in a browser. An API key with the `admin` scope can read the connection. Only a browser session can change it.
- On GitHub, you can create a GitHub App for the account that will own it. For an organization, be one of its owners.
- The server can open `https://api.github.com`. GitHub needs to reach the server only for the [webhook](#turn-on-the-webhook), which is optional.
- You open Resolay at `RESOLAY_PUBLIC_URL`, because GitHub sends the browser back to that address.

## Connect

1. In Resolay, open **Settings > Administration > GitHub**. Enter the GitHub organization that will own the app, or leave the field empty for your own GitHub account. Choose **Create GitHub App**.
2. GitHub shows the name of the app, which must be unique on GitHub. Change it if GitHub asks, and confirm.
3. GitHub sends you back to Resolay, which stores the app's private key encrypted under `RESOLAY_SECRET_KEY`. Do this within one hour and in the browser session that you started in.
4. Choose **Install on GitHub**, then **Only select repositories**, pick the repositories, and choose **Install**.
5. If an organization owns the app, decide who may add repositories later. By default, an admin of a repository in the organization can add that repository to the installation. To leave the choice to organization owners, open the organization's **Settings** on GitHub, choose **Member privileges**, and under **GitHub Apps** clear **Allow repository admins to install GitHub Apps for their repositories**. Choose **Save**.
6. Back in Resolay, choose **Read again**. The page lists the repositories and says when the list is from. The server asks GitHub at most every 30 seconds, so a younger list stays as it is.

When GitHub does not answer a read, the page keeps the last list and its time, and says so. It shows an app whose installation is suspended on GitHub as not installed.

## Who sees what

Everyone who can read a task sees the title and state of its pull requests from every repository the app is installed on, private ones too, and anyone who can edit a task can link any of them. Anyone who can open a pull request between branches of these repositories can link it to tasks of every Team by naming them, and so change their status, even without an account here: people who can push, members of the organization, and readers of a private repository. So choose **Only select repositories**, and pick only repositories whose pull request titles everyone in the workspace may see. In an organization, a repository's admin can add it too, unless an owner turned that off in step 5. To take a repository back, remove it from the app on GitHub. It leaves the list at the next read.

## Links that pull requests add

A pull request is linked to each task that it names. The link says **Added automatically**, and nothing is written on GitHub. The server looks for new names every 5 minutes, and within seconds with the [webhook](#turn-on-the-webhook). It starts with changes made after the repository came into the list, or after the upgrade to the first version with automatic links.

| Where       | What names `ENG-42`                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------- |
| Branch name | The identifier in any case, such as `eng-42` or `ada/eng-42-csv-export`                                   |
| Title       | `ENG-42` in upper case, or the address of the task on this server                                         |
| Description | The same, but only after one of the words below. HTML, code, quotes and descriptions of bots are not read |

A word before the identifier sets the kind of the link. In the title and the branch name, an identifier without a word closes.

| Kind        | Words                                                                                   |
| ----------- | --------------------------------------------------------------------------------------- |
| Closes      | close, fix, resolve, complete, implement, and their other forms, such as `Fixes ENG-42` |
| Contributes | `ref`, `refs`, `references`, `part of`, `contributes to`, `toward`, `towards`           |
| Relates     | `relates to`, `related to`                                                              |
| No link     | `skip`, `ignore`                                                                        |

A word also counts for a list, as in `Fixes ENG-42, ENG-43 and ENG-44`. If a pull request names a task twice, `skip` and `ignore` win, then the higher row.

- An earlier identifier of a task counts, from before it moved to another Team or before its Team got a new key.
- A date or a version, such as `web-2024-10-01` or `eng-42.1`, names no task.
- Only the first 16,384 characters of a description are read. A longer one is read up to the last blank line before that, and not at all if there is none. The definition of a reference link after that point does not count.
- A pull request from a fork links nothing. A pull request gets at most 10 automatic links, for the first tasks that it names, and only its first 100 names are looked up. An archived task and a task with 20 links get no link.
- A later change of the text adds links and removes none, except that `skip` or `ignore` before an identifier removes the automatic link. That link comes back when the word is gone.
- A link that a person or an agent removed does not come back by itself, also after the repository was renamed. There is one exception: the link was removed while the repository was missing from the list, and the repository came back under a new name while another repository had its old one.

The server keeps none of the branch names and descriptions that it reads.

## Status changes

A task moves to another status when its linked pull requests reach a new stage. To choose the statuses, open **Settings > Your teams > [team] > Pull requests**.

| Stage     | Reached when                                                         | Default                        |
| --------- | -------------------------------------------------------------------- | ------------------------------ |
| Draft     | The pull request is a draft                                          | No change                      |
| Opened    | It is open and no draft                                              | The first **Started** status   |
| In review | A review is requested, or its review is approved or asks for changes | No change                      |
| Merged    | It is merged                                                         | The first **Completed** status |

A stage with **No change** uses the status of the stage above it, except **Merged**, which then leaves the task as it is.

- **Several pull requests.** The stage is **Merged** when every link that closes the task is merged. Until then, the open pull request with the lowest stage counts. A pull request that was closed without a merge does not count. A link that someone added closes the task.
- **Kinds.** A link that contributes moves the task at every stage except **Merged**. A link that relates never does.
- **Only forward.** A task moves to a status that comes later in the order of its Team, and never out of a completed or canceled status. An archived task does not move.
- **Statuses set by hand.** Someone who changes the status keeps it until the pull requests reach a stage with another status. If a stage leads to the same status as the one before, the task stays where the person put it.
- **Old merges.** A merge from before the repository came into the list, or from before someone added the link, changes nothing.
- **Waiting.** The task stays as it is until the server has read each of its pull requests once. One that GitHub answers with `403` or `404` does not count.

The server's own actor makes the change, and the history names the pull request. When a merge also moves the task to a completed status, a subscriber gets one notification, the one for the status.

### Stacked pull requests

Turn on **Only merges into the default branch** under **Merged** if your Team uses stacked pull requests. By default, a merge into any branch counts.

For example, a pull request for a button merges into the branch for a new toolbar. With the option on, the button task keeps its status. The pull request still shows as merged. When the toolbar reaches `main`, check the button task and update it by hand.

Every pull request that closes the task must merge into its repository's default branch. Resolay checks the target and the default branch when it first sees the merge. If either is unknown, the task keeps its status. If you turn the option off, a merge that it held back counts the next time Resolay reads the task's pull requests.

## What the app may do

The app has read access to four repository permissions: Metadata, Pull requests, Checks, and Commit statuses. It asks for no organization or account permission and no write access. It subscribes to the events Pull request, Pull request review, Check suite, Status, and Repository. Its webhook is inactive until you turn it on, and only the account that owns the app can install it. Compare these with the app's settings on GitHub after you create it.

## When you come back and nothing is connected

| The page says                                                              | Why                                                                                                                                                              |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| This setup was started in another browser session or more than an hour ago | You signed in again, used another browser, or took longer than an hour.                                                                                          |
| GitHub did not accept the code                                             | The address held a code that was used before, or that GitHub issued more than an hour ago.                                                                       |
| GitHub could not be reached                                                | The server got no answer from `https://api.github.com`. **Try again** reads the connection and, if there is none, sends the same code.                           |
| The server did not answer                                                  | The browser got no answer from the server, which may have connected all the same. **Try again** reads the connection and, if there is none, sends the same code. |
| GitHub is already connected                                                | The server has a connection, for example because another owner connected at the same time.                                                                       |

In the first two cases, start again from step 1. If GitHub already created an app that the server did not store, delete it first: open the app's settings on GitHub, choose **Advanced**, and delete the app. Resolay removes the code from the address as soon as it has read it.

## Turn on the webhook

The server reads open pull requests every 5 minutes. With the webhook, GitHub tells the server about a change, and the server reads that pull request within seconds.

1. Let `POST /integrations/github/webhook` through your firewall or access proxy without a sign-in, and no other path.
2. In Resolay, open **Settings > Administration > GitHub** and choose **New secret**. The server gives GitHub a new secret and the address of the webhook.
3. In the [app's settings on GitHub](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration), under **Webhook**, select **Active**. Keep the SSL verification on, and save. If version 0.7.0 created the app, also open **Permissions & events**, select **Status** under **Subscribe to events**, and save.
4. Push to a linked pull request, or close and reopen it. In Resolay, choose **Read again**. The page then says when the last signed delivery came. It can be up to a minute behind.

A delivery only says what to read again. The server reads the pull request or the list of repositories from GitHub and stores nothing else from the delivery. GitHub does not repeat a delivery that failed, and the regular reads bring that change.

GitHub shows the answer to each delivery under **Advanced** in the app's settings:

| Answer | Why                                                                                                                                                                            |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `202`  | The signature is right.                                                                                                                                                        |
| `400`  | The delivery is not JSON, or lacks a field that the server needs. Choose **New secret**, which also sets the format.                                                           |
| `401`  | The signature does not match. Choose **New secret**.                                                                                                                           |
| `404`  | The server is not connected to GitHub.                                                                                                                                         |
| `408`  | The delivery did not arrive completely within 10 seconds.                                                                                                                      |
| `413`  | The delivery is larger than 2 MiB.                                                                                                                                             |
| `429`  | The address sent 60 deliveries with a wrong signature, a `408`, a `413` or a broken connection. One more fits each minute. If the signatures are wrong, choose **New secret**. |
| `503`  | The server is busy with other deliveries, and no place became free within 5 seconds.                                                                                           |

## Replace the webhook secret

Replace the secret when it may have leaked, or when `RESOLAY_SECRET_KEY` changed. Choose **New secret**. The old secret stays valid for one more hour, so no delivery on its way is lost. When GitHub does not confirm the new secret, the old one stays valid and you can choose **New secret** again. After `RESOLAY_SECRET_KEY` changed, replace the private key first.

## Replace the private key

Replace the key when it may have leaked, or when `RESOLAY_SECRET_KEY` changed and the server can no longer open the stored key. In that case the list stays as old as it is, and the page says that GitHub did not answer the last read or that the server cannot open the stored key.

1. In the app's settings on GitHub, open **Credentials** and, under **Key pairs**, choose **New key**. GitHub downloads a `.pem` file.
2. In Resolay, paste the contents of the file into **New private key** and choose **Replace key**. Resolay stores the key only if GitHub confirms that it belongs to this app.
3. On GitHub, under **Key pairs**, delete the old key.

## Disconnect

**Disconnect** deletes the app's key, the webhook secrets, the list of repositories, and everything the server read about pull requests from GitHub. Links between tasks and pull requests stay, with the titles typed for them. The app stays on GitHub until you delete it there, under **Advanced** in its settings.

Connecting, replacing the key or the webhook secret, and disconnecting each write an entry to the [audit log](../operating/audit-log.md#github-connection).
