# Projects

Projects bring work from several teams together. Each Project has a lead team, and each linked task belongs to one of the participating teams. A task can belong to at most one Project.

## Find a Project

Choose **Projects** in the sidebar to see Projects available to you. Search by name, filter by team or state, order by target date or name, or choose **Show archived** to see archived Projects instead. Until you choose another **State**, the list leaves out completed and canceled Projects, also among archived ones. Choose **All states** to see every Project. A team page also links to its Projects. Search, filters, and order are part of the page address, so you can share that view with another person. Each row also shows how many open tasks are overdue or blocked when either count is above zero.

Press **Ctrl+K** or **⌘K** and type a Project name to open it directly. Project results appear alongside matching tasks.

## Create and edit

Choose **Create project**, enter a name, and choose a lead team. Add other participating teams and optionally choose a lead, state, dates, and description. The lead must be a member of a participating team, or any active person when a participating team is public. Open the Project to edit its properties or add and remove teams.

After you save a change, you can add and remove teams again when the page has read the Project from the server. If that read fails, choose **Try again**. The other properties stay editable.

A team cannot be removed while any of its tasks are linked to the Project, including archived tasks. Move those tasks out of the Project first. Members of the lead team can archive or restore a Project. In the web app or with an `admin` key, so can everyone when the lead team is public.

## Work on a Project

Use **Filter** to narrow the Project's task list by assignee, holder, priority, due date, updated, or text; the filter stands in the page address and works with **Back**. Use **Display** to change how the Project's tasks are shown, including grouping by assignee. Your display choices are saved for your account across all Projects, devices, and offline sessions.

Choose **New task** in **Tasks**, or press **C** with single-key shortcuts on, to start a task in the Project. The button appears when the Project is not archived and you belong to a participating team. The form keeps your usual team if it participates or selects another of your participating teams. You can clear **Project**. The form leaves it empty if none of your teams participate. A resumed draft keeps its own choices.

## Plan an initiative

An initiative is a goal with an owner, a target date and the tasks it requires. Use one to agree on a result that needs several tasks, and to see how much of it is left.

On the Project page, under **Initiatives**, choose **Create initiative**, fill in the form and pick at least one unarchived task of the Project or of a Project that you link there. Everyone who can open the Project, now or later, sees the name, goal, owner and target date.

The list shows the initiatives that start in the Project first, then those of other Projects that link it, each with the name of the Project where it starts. You see one of another Project only if you can open that Project. Withdrawn ones are listed only on the Project where they start.

If the form says that it is unclear whether the initiative was saved, save again without changing it. It is not created twice. If you change it first, look for your earlier save in the list before you save again. The list leaves out an initiative that was withdrawn since, so look under **Withdrawn initiatives** too. If someone else added an initiative in the meantime, the form shows the current ones and keeps your draft. The draft stays in this browser tab until you save it, discard it or sign out.

The page of an initiative shows how much is left. **Completion** is the share of completed tasks among the completed and remaining ones. It stays below 100% while any task remains or needs review. Choose a number to list its tasks; the address keeps your choice, so you can share it. **Needs review** holds required tasks that are outside the initiative's Projects or were archived before they were finished, so it can still hold open work. Only work visible to you is counted.

On its page, choose **Edit** to change the name, goal, owner or target date. Choose **Add task** to require another unarchived task of a linked Project, and **Exclude** or **Restore** on a task to change what the initiative requires; the **Excluded** number lists what you took out. If someone else edited the initiative since you opened the form, **Save** stores nothing: look at the current values, then save again. To require tasks of another Project, choose **Link project** on the page of the initiative. **Unlink** removes that Project again. Its required tasks then need review until you link it again, move them to a linked Project or exclude them. To withdraw an initiative that is no longer wanted, choose **Withdraw** at the end of its page. While it is withdrawn, it allows no change, and the Project page lists it only under **Withdrawn initiatives**. Choose **Reinstate** on its page to take it back.

## Set a milestone

A milestone is a name, a target date and the tasks that must be done by then, in one Project. Use one to see what is left before a date. It changes no due date, and not the progress or health of the Project.

On the Project page, under **Milestones**, choose **Create milestone**, enter a name and a target date, and pick at least one unarchived task of the Project. Everyone who can open the Project, now or later, sees the name and target date. A task can be in one milestone of a Project at a time. If you pick a task that another milestone holds, nothing is saved and your draft stays.

The list shows how many tasks of each milestone are done. The page of a milestone works like the page of an initiative: **Completion**, the numbers and the tasks behind them, **Edit** for the name and target date, and **Add task**, **Exclude** and **Restore**. To move a task, choose **Move to milestone** on it and pick another milestone of the Project. It leaves this one and joins the other in one step. A milestone cannot be removed yet.

You can also work with milestones through the [CLI](../cli.md), the [API](../api.md#milestones) or an [agent](../mcp.md#milestones).

## Write down a commitment

When the work in a Project relies on a promise of another Team, write down what this Project itself commits to. The commitment stays in the Project when the other Team and its work are deleted. Settle it later with a reason. Everyone who can open the Project, now or later, reads both texts, and nobody can edit or delete them.

On the Project page, under **Commitments**, choose **Write commitment** and write the text in Markdown. The open commitments are listed there, newest first. To end one, choose **Settle** on it and write how it ended and why. It then moves to **Settled commitments**, with both texts. In an archived Project you can only read them.

If the form says that it is unclear whether your text was saved, save again without changing it. It is not saved twice. If you change it first, look for your earlier save before you save again. If someone else added a commitment in the meantime, the form shows the current ones and keeps your draft. If someone else settled the commitment first, your text is not saved, and **Show your unsaved text** under **Settled commitments** opens it again. The draft stays in this browser tab until you save it, discard it or sign out, or until the Project can no longer be found.

You can also work with commitments through the [CLI](../cli.md), the [API](../api.md#commitments) or an [agent](../mcp.md#commitments).

## Share a Project update

Choose **Write update**, set the Project's health, and say what changed and what you need from others. Everyone who can open the Project can read its updates, including people who join later.

On the Projects list, follow **Latest update** to open the newest update. Choose **Earlier updates** to see older posts. Use an update's menu to copy it as Markdown, or to edit or delete your own post. Managers of the lead team can also delete updates. Archived Projects keep their update history. Use **Add reaction** or click an existing reaction button on an update to set or remove your reaction without sending notifications.

## Progress and visibility

The Project page shows linked tasks, progress, overdue and blocked open task counts, and how many tasks were completed in the last seven days for the teams you can see. Selecting any of those counts jumps to the task list filtered to those tasks. Completed tasks count as complete and tasks in progress count as one quarter complete. Backlog and unstarted tasks count toward the total. Archived, triage, and canceled tasks do not count. When no tasks count, progress shows 0%.

The task rows and progress refresh as teammates change tasks. While offline, the current tab can show the rows and progress it already loaded.

You can see a Project when you belong to at least one participating team or when one participating team is public and you use the web app or an `admin` key. You can edit every Project that you can see, unless it is archived. Team names, tasks, and counts are limited to the teams visible to you, so another person may see different totals for the same Project.
