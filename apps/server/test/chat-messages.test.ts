import {
  CommentCreatedEvent,
  TaskAssignedEvent,
  TaskChildrenResolvedEvent,
  TaskCreatedEvent,
  TaskDelegatedEvent,
  TaskUnblockedEvent,
  TaskUpdatedEvent,
} from "@resolay/schema";
import { describe, expect, test } from "vitest";
import {
  type ChatEvent,
  type ChatNotice,
  chatContent,
  closedBy,
} from "../src/chat/content.ts";
import { discordMessage } from "../src/chat/discord.ts";
import { slackMessage } from "../src/chat/slack.ts";
import { noChildren } from "./task-fixtures.ts";

const taskUrl = "https://resolay.example.test/tasks/ENG-42";
const at = "2026-12-01T09:00:00.000Z";
const later = "2026-12-02T17:30:00.000Z";

const uuid = (n: number) =>
  `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const ids = {
  alice: uuid(1),
  ada: uuid(2),
  project: uuid(3),
  task: uuid(4),
  status: uuid(5),
  change: uuid(6),
  comment: uuid(7),
  event: uuid(8),
  blocker: uuid(9),
  child: uuid(10),
  doneStatus: uuid(11),
};

const alice = {
  id: ids.alice,
  kind: "human",
  handle: "alice",
  displayName: "Alice",
};
const ada = { id: ids.ada, kind: "agent", handle: "ada", displayName: "Ada" };

const task = {
  id: ids.task,
  identifier: "ENG-42",
  projectId: ids.project,
  number: 42,
  title: "Add CSV export",
  description: "",
  statusId: ids.status,
  priority: 0,
  assigneeId: null,
  delegateId: null,
  parentId: null,
  labelIds: [],
  dueOn: null,
  holderId: null,
  creatorId: ids.alice,
  isBlocked: false,
  childCounts: noChildren,
  version: 1,
  createdAt: at,
  updatedAt: at,
  completedAt: null,
  canceledAt: null,
  archivedAt: null,
};

function envelope(
  type: ChatEvent["type"],
  data: unknown,
  { actor = alice, subject = { type: "task", id: ids.task } } = {},
) {
  return {
    id: ids.event,
    seq: 1,
    occurredAt: at,
    actor: { id: actor.id, kind: actor.kind },
    subject,
    taskId: ids.task,
    projectId: ids.project,
    schemaVersion: 1,
    type,
    data,
  };
}

const change = (changes: unknown, actorId = ids.alice) => ({
  id: ids.change,
  taskId: ids.task,
  actorId,
  createdAt: at,
  changes,
  relay: true,
});

const handoff = (body: string, authorId = ids.alice) => ({
  id: ids.comment,
  taskId: ids.task,
  authorId,
  parentId: null,
  body,
  createdAt: at,
  editedAt: null,
  deletedAt: null,
  type: "handoff",
  changeId: ids.change,
});

function notice(
  event: ChatEvent,
  { writer = "Alice", title = task.title } = {},
): ChatNotice {
  return { event, writer, task: { identifier: "ENG-42", title }, taskUrl };
}

function delegation({
  writer = "Alice",
  title = task.title,
  delegateName = "Ada",
  note = "Export the visible columns only.",
} = {}): ChatNotice {
  const event = TaskDelegatedEvent.parse(
    envelope("task.delegated", {
      object: { ...task, title, delegateId: ids.ada, holderId: ids.ada },
      change: change({ delegateId: { from: null, to: ids.ada } }),
      handoff: handoff(note),
      delegate: {
        previous: null,
        current: { ...ada, displayName: delegateName },
      },
      assignee: null,
    }),
  );
  return notice(event, { writer, title });
}

function handBack(assignee: typeof alice | null): ChatNotice {
  const event = TaskDelegatedEvent.parse(
    envelope(
      "task.delegated",
      {
        object: {
          ...task,
          assigneeId: assignee?.id ?? null,
          holderId: assignee?.id ?? null,
        },
        change: change({ delegateId: { from: ids.ada, to: null } }, ids.ada),
        handoff: handoff("The export streams rows as it reads them.", ids.ada),
        delegate: { previous: ada, current: null },
        assignee,
      },
      { actor: ada },
    ),
  );
  return notice(event, { writer: "Ada" });
}

function closing(field: "completedAt" | "canceledAt") {
  return TaskUpdatedEvent.parse(
    envelope("task.updated", {
      object: { ...task, statusId: ids.doneStatus, [field]: later },
      previous: { statusId: ids.status, [field]: null },
    }),
  );
}

function commented(body: string): ChatNotice {
  const event = CommentCreatedEvent.parse(
    envelope(
      "comment.created",
      {
        object: {
          ...handoff(body),
          type: "comment",
          changeId: null,
        },
        mentions: [],
      },
      { subject: { type: "comment", id: ids.comment } },
    ),
  );
  return notice(event);
}

const resolved = (id: string, identifier: string) => ({
  id,
  identifier,
  projectId: ids.project,
  statusType: "completed",
});

const goldenCases: Record<string, ChatNotice> = {
  "task-created": notice(
    TaskCreatedEvent.parse(envelope("task.created", { object: task })),
  ),
  "task-assigned": notice(
    TaskAssignedEvent.parse(
      envelope("task.assigned", {
        object: { ...task, assigneeId: ids.ada, holderId: ids.ada },
        change: change({ assigneeId: { from: null, to: ids.ada } }),
        handoff: handoff("Start from the task list view."),
        assignee: { previous: null, current: ada },
        delegate: null,
      }),
    ),
  ),
  "task-unassigned": notice(
    TaskAssignedEvent.parse(
      envelope("task.assigned", {
        object: task,
        change: change({ assigneeId: { from: ids.ada, to: null } }),
        handoff: null,
        assignee: { previous: ada, current: null },
        delegate: null,
      }),
    ),
  ),
  "task-delegated": delegation(),
  "task-handed-back": handBack(alice),
  "task-handed-back-without-assignee": handBack(null),
  "task-completed": notice(closing("completedAt")),
  "task-canceled": notice(closing("canceledAt")),
  "task-unblocked": notice(
    TaskUnblockedEvent.parse(
      envelope("task.unblocked", {
        object: task,
        blockers: [resolved(ids.blocker, "ENG-41")],
      }),
    ),
  ),
  "task-children-resolved": notice(
    TaskChildrenResolvedEvent.parse(
      envelope("task.children_resolved", {
        object: task,
        children: [resolved(ids.child, "ENG-43")],
      }),
    ),
  ),
  "comment-created": commented("Should archived tasks be exported too?"),
};

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe.each(Object.entries(goldenCases))("%s", (name, golden) => {
  test("renders the Discord message of its golden file", async () => {
    await expect(json(discordMessage(golden))).toMatchFileSnapshot(
      `golden/chat/${name}.discord.json`,
    );
  });

  test("renders the Slack message of its golden file", async () => {
    await expect(json(slackMessage(golden))).toMatchFileSnapshot(
      `golden/chat/${name}.slack.json`,
    );
  });
});

describe("Discord escaping", () => {
  test.each([
    [
      "a backslash, so text cannot escape the formatter's syntax",
      "a\\b",
      "a\\\\b",
    ],
    [
      "an asterisk, which makes bold, italics, and bullets",
      "*bold*",
      "\\*bold\\*",
    ],
    [
      "an underscore, which makes italics and underlines",
      "__under__",
      "\\_\\_under\\_\\_",
    ],
    ["a tilde, which makes strikethrough", "~~gone~~", "\\~\\~gone\\~\\~"],
    ["a pipe, which makes spoilers", "||hidden||", "\\|\\|hidden\\|\\|"],
    ["a backtick, which makes code", "`code`", "\\`code\\`"],
    [
      "brackets, which make masked links",
      "[y](https://x)",
      "\\[y\\](https://x)",
    ],
    [
      "a less-than sign, which opens every mention and tag",
      "<@123> <#9> <t:1>",
      "\\<@123\\> \\<#9\\> \\<t:1\\>",
    ],
    [
      "a greater-than sign, which makes block quotes",
      ">>> quoted",
      "\\>\\>\\> quoted",
    ],
    [
      "a hash at a line start, which makes headings",
      "# big\n  ### small",
      "\\# big\n  \\### small",
    ],
    [
      "a hyphen at a line start, which makes bullets and subtext",
      "- item\n-# small",
      "\\- item\n\\-# small",
    ],
    [
      "a number and dot at a line start, which make numbered lists",
      "1. one\n 2. two",
      "1\\. one\n 2\\. two",
    ],
  ])("escapes %s", (_, text, description) => {
    const body = `\`\`\`\`\n${text}\n\`\`\`\``;
    expect(discordMessage(commented(body)).embeds[0]?.description).toBe(
      description,
    );
  });

  test("leaves a hash, a hyphen, and a numbered dot alone inside a line", () => {
    const body = "Fix #12 - see step 1. first";
    expect(discordMessage(commented(body)).embeds[0]?.description).toBe(body);
  });
});

describe("Slack escaping", () => {
  test("escapes &, <, and > in task text everywhere it appears", () => {
    const message = slackMessage(
      delegation({
        writer: "R&D <bot>",
        title: "Fix a<b & c>d",
        delegateName: "Q&A",
        note: "x < y && y > z",
      }),
    );
    const line =
      "R&amp;D &lt;bot&gt; delegated ENG-42 Fix a&lt;b &amp; c&gt;d to Q&amp;A";
    expect(message.text).toBe(line);
    expect(message.blocks.map((block) => block.text.text)).toEqual([
      `R&amp;D &lt;bot&gt; delegated <${taskUrl}|ENG-42> Fix a&lt;b &amp; c&gt;d to Q&amp;A`,
      "x &lt; y &amp;&amp; y &gt; z",
    ]);
  });
});

const hostileTexts = [
  "@everyone",
  "@here",
  "<@123>",
  "<!channel>",
  "<!here>",
  "<https://x|y>",
  "[y](https://x)",
  "\\[y](https://x)",
  "&lt;!channel&gt;",
  "`<@123>`",
];

const placements = {
  title: (text: string) => delegation({ title: `Ship ${text} today` }),
  name: (text: string) => delegation({ writer: text, delegateName: text }),
  excerpt: (text: string) => delegation({ note: `Ping ${text} please` }),
};

const ownDiscordLinks = [`[ENG-42](${taskUrl})`, `[…](${taskUrl})`];
const ownSlackLinks = [`<${taskUrl}|ENG-42>`, `<${taskUrl}|…>`];

describe.each(Object.entries(placements))(
  "a %s with a mention or a link",
  (_, place) => {
    test.each(hostileTexts)(
      "%s mentions and links nobody on Discord",
      (text) => {
        const message = discordMessage(place(text));
        expect(message.allowed_mentions).toEqual({ parse: [] });
        const [embed] = message.embeds;
        for (const rendered of [
          message.content,
          embed?.title ?? "",
          embed?.description ?? "",
        ]) {
          for (const link of rendered.match(/(?<!\\)\[[^\]]*\]\([^)]*\)/g) ??
            []) {
            expect(ownDiscordLinks).toContain(link);
          }
          expect(rendered).not.toMatch(/(?<!\\)</);
        }
      },
    );

    test.each(hostileTexts)("%s mentions and links nobody on Slack", (text) => {
      const message = slackMessage(place(text));
      for (const rendered of [
        message.text,
        ...message.blocks.map((block) => block.text.text),
      ]) {
        const taskText = ownSlackLinks.reduce(
          (remaining, link) => remaining.replaceAll(link, ""),
          rendered,
        );
        expect(taskText).not.toMatch(/[<>]/);
      }
    });
  },
);

describe("excerpts", () => {
  test("cuts a 501-character note to 500 with an ellipsis, which links to the task on Discord", () => {
    const body = "a".repeat(501);
    expect(discordMessage(commented(body)).embeds[0]?.description).toBe(
      `${"a".repeat(499)}[…](${taskUrl})`,
    );
    expect(slackMessage(commented(body)).blocks[1]?.text.text).toBe(
      `${"a".repeat(499)}…`,
    );
  });

  test.each([
    ["bold", "a **b** c", "a b c", "a b c"],
    ["a link", "[notes](https://a.example/x)", "notes", "notes"],
    ["inline code", "run `a*b`", "run a\\*b", "run a*b"],
    ["a code block", "```\na < b\n- c\n```", "a \\< b\n\\- c", "a &lt; b\n- c"],
    [
      "the indentation and inner spaces of code",
      "```\nif x:\n\n    a  = 1\n```\n`c  d`",
      "if x:\n\n    a  = 1\nc  d",
      "if x:\n\n    a  = 1\nc  d",
    ],
    [
      "an image without a description",
      "![](https://a.example/x)",
      "Image",
      "Image",
    ],
    ["a list", "- one\n- two", "one\ntwo", "one\ntwo"],
    ["a table", "|a|b|\n|-|-|\n|c|d|", "a b\nc d", "a b\nc d"],
    ["a quote", "> one\n\ntwo", "one\ntwo", "one\ntwo"],
    ["mentions", "@bob see ENG-7", "@bob see ENG-7", "@bob see ENG-7"],
    ["an HTML comment", "one <!-- x --> two", "one two", "one two"],
    ["an image", "![Chart](https://a.example/x)", "Chart", "Chart"],
  ])("shows %s as text", (_, body, discord, slack) => {
    for (const shown of [commented(body), delegation({ note: body })]) {
      expect(discordMessage(shown).embeds[0]?.description).toBe(discord);
      expect(slackMessage(shown).blocks[1]?.text.text).toBe(slack);
    }
  });

  test("Slack gets the text as plain text without emoji, so it reads no marks in it", () => {
    const text = "*a* _b_ ~c~ `d` :tada: <!here> & e";
    expect(slackMessage(commented(`\`\`${text}\`\``)).blocks[1]).toEqual({
      type: "section",
      text: {
        type: "plain_text",
        text: "*a* _b_ ~c~ `d` :tada: &lt;!here&gt; &amp; e",
        emoji: false,
      },
    });
  });

  test("a note cut inside a link shows the link's text without its address", () => {
    const body = `One\n\n${"a".repeat(480)}\n\n[Notes about the release](https://a.example/${"b".repeat(3000)})`;
    const text = `One\n${"a".repeat(480)}\nNotes about th`;
    expect(discordMessage(commented(body)).embeds[0]?.description).toBe(
      `${text}[…](${taskUrl})`,
    );
    expect(slackMessage(commented(body)).blocks[1]?.text.text).toBe(`${text}…`);
  });

  test("keeps a 500-character note whole", () => {
    const body = "a".repeat(500);
    expect(discordMessage(commented(body)).embeds[0]?.description).toBe(body);
    expect(slackMessage(commented(body)).blocks[1]?.text.text).toBe(body);
  });

  test("counts code points, so an emoji at the boundary stays whole", () => {
    const body = `${"a".repeat(498)}😀😀😀`;
    expect(discordMessage(commented(body)).embeds[0]?.description).toBe(
      `${"a".repeat(498)}😀[…](${taskUrl})`,
    );
    expect(slackMessage(commented(body)).blocks[1]?.text.text).toBe(
      `${"a".repeat(498)}😀…`,
    );
  });

  test.each(["", " \n\n ", "<!-- hidden -->", "---\n\n> "])(
    "leaves a comment without text, %j, out",
    (body) => {
      expect(discordMessage(commented(body)).embeds[0]).not.toHaveProperty(
        "description",
      );
      expect(slackMessage(commented(body)).blocks).toHaveLength(1);
    },
  );
});

const codePoints = (text: string, count: number) =>
  Array.from(text.repeat(count)).slice(0, count).join("");

describe.each(["&", "*", "<", "😀", "@here", "\n1. "])(
  "maximal inputs made of %j",
  (filler) => {
    const maximal = delegation({
      writer: codePoints(filler, 100),
      title: codePoints(filler, 500),
      delegateName: codePoints(filler, 100),
      note: codePoints(filler, 20_000),
    });

    test("fit Discord's limits, cut with an ellipsis and no split escape", () => {
      const {
        content,
        embeds: [embed],
      } = discordMessage(maximal);
      const title = embed?.title ?? "";
      const description = embed?.description ?? "";
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(title.length).toBeLessThanOrEqual(256);
      expect(description.length).toBeLessThanOrEqual(4096);
      expect(title).toMatch(/…$/);
      expect(title).not.toMatch(/(?<!\\)(\\\\)*\\…$/);
      for (const text of [content, title, description]) {
        expect(text.isWellFormed()).toBe(true);
      }
    });

    test("fit Slack's limits, cut with an ellipsis and no split entity", () => {
      const { text, blocks } = slackMessage(maximal);
      expect(text.length).toBeLessThanOrEqual(4000);
      for (const block of blocks) {
        expect(block.text.text.length).toBeLessThanOrEqual(3000);
      }
      for (const rendered of [
        text,
        ...blocks.map((block) => block.text.text),
      ]) {
        expect(rendered).not.toMatch(/&(?!amp;|lt;|gt;)/);
        expect(rendered.isWellFormed()).toBe(true);
      }
    });
  },
);

describe("task.updated", () => {
  const retitled = TaskUpdatedEvent.parse(
    envelope("task.updated", {
      object: { ...task, title: "Add CSV and JSON export" },
      previous: { title: task.title },
    }),
  );
  const reopened = TaskUpdatedEvent.parse(
    envelope("task.updated", {
      object: task,
      previous: { statusId: ids.doneStatus, completedAt: later },
    }),
  );
  const retitledWhileCompleted = TaskUpdatedEvent.parse(
    envelope("task.updated", {
      object: { ...task, title: "Add CSV and JSON export", completedAt: later },
      previous: { title: task.title },
    }),
  );
  const others = [retitled, reopened, retitledWhileCompleted];

  test("closedBy names the closing an update makes, and null for any other update", () => {
    expect(closedBy(closing("completedAt"))).toBe("completed");
    expect(closedBy(closing("canceledAt"))).toBe("canceled");
    for (const other of others) expect(closedBy(other)).toBeNull();
  });

  test("an update that neither completes nor cancels the task is refused", () => {
    for (const other of others) {
      expect(() => chatContent(notice(other))).toThrow(Error);
    }
  });
});
