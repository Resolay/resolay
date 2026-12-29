import { fileURLToPath } from "node:url";
import { createTaskRoute, getTaskRoute } from "@resolay/schema";
import { build } from "vite";
import type { roundTrip } from "./editor-paste-fixtures.ts";
import { workspace } from "./people.ts";
import { openSignedIn } from "./sign-in.ts";
import { expect, type Page, test } from "./test.ts";

const pageHtml = `<h2>Runbook</h2><p>Read the <a href="https://example.test/guide">guide</a>.</p><ul><li>Check <code>status</code></li></ul>`;
const pageMarkdown =
  "## Runbook\n\nRead the [guide](https://example.test/guide).\n\n- Check `status`";

const clips = [
  {
    source: "browser page",
    text: "Runbook\nRead the guide.\nCheck status",
    html: pageHtml,
    markdown: pageMarkdown,
  },
  {
    source: "document",
    text: "作業手順\n承認を待つ\n次の手順\nSELECT\n  1;",
    html: `<!--StartFragment--><p class="DocumentParagraph"><b>作業手順</b></p><blockquote><p>承認を待つ</p></blockquote><p style="font-style:italic"><a href="ftp://example.test">次の手順</a><img src="data:image/png;base64,AA=="><script>hidden text</script></p><pre><code class="language-sql">SELECT<br>  1;</code></pre><!--EndFragment-->`,
    markdown:
      "**作業手順**\n\n> 承認を待つ\n\n次の手順\n\n```sql\nSELECT\n  1;\n```",
  },
  {
    source: "document with styled spans",
    text: "Release\nCheck status daily.\nReview\nOpen the guide",
    html: `<b style="font-weight:normal;" id="docs-internal-guid-example"><h2><span style="font-weight:700">Release</span></h2><p>Check <span style="font-weight:700">status</span> <span style="font-style:italic">daily</span>. <span style="text-decoration:line-through">Old</span></p><ul><li><p>Review</p><ul><li><p>Open the <a href="https://example.test/guide">guide</a></p></li></ul></li></ul></b>`,
    markdown:
      "## Release\n\nCheck **status** *daily*. ~~Old~~\n\n- Review\n\n  - Open the [guide](https://example.test/guide)",
  },
  {
    source: "spreadsheet",
    text: "Region\tCount\n東京\t2",
    html: `<table cellspacing="0" cellpadding="0"><tbody><tr><td>Region</td><td>Count</td></tr><tr><td>東京</td><td>2</td></tr></tbody></table>`,
    markdown: "| Region | Count |\n| --- | --- |\n| 東京 | 2 |",
  },
  {
    source: "code editor",
    text: "    const count = 2;\n      return count;",
    html: `<div><span style="color:#679;font-weight:700">const</span><span> count = 2;</span></div><div><span style="font-style:italic">return count;</span></div>`,
    markdown: "```\nconst count = 2;\n  return count;\n```",
  },
] as const;

test.describe("clipboard conversion", () => {
  let script: string;
  test.beforeAll(async () => {
    const bundle = await build({
      configFile: false,
      logLevel: "silent",
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: {
        write: false,
        lib: {
          entry: fileURLToPath(
            new URL("./editor-paste-fixtures.ts", import.meta.url),
          ),
          formats: ["iife"],
          name: "clipboardTest",
        },
      },
    });
    const output = Array.isArray(bundle) ? bundle[0] : bundle;
    const chunk = output && "output" in output ? output.output[0] : undefined;
    if (chunk?.type !== "chunk")
      throw new Error("Missing clipboard test bundle");
    script = chunk.code;
  });

  for (const { source, text, html, markdown } of clips) {
    test(`clipboard from a ${source} round-trips through Markdown`, async ({
      page,
    }) => {
      await page.addScriptTag({ content: script });
      const result = await page.evaluate(
        ({ text, html }) => {
          const { clipboardTest } = window as unknown as {
            clipboardTest: { roundTrip: typeof roundTrip };
          };
          return clipboardTest.roundTrip(text, html);
        },
        { text, html },
      );
      expect(result).toEqual({ markdown, equal: true });
    });
  }
});

async function taskEditor(page: Page, title: string) {
  const { api, project } = await workspace();
  const { task } = await api.request(createTaskRoute, {
    body: { projectId: project.id, title },
  });
  await openSignedIn(page, api, `/tasks/${task.identifier}`);
  const editor = page.getByRole("textbox", { name: "Description" });
  await editor.focus();
  const saved = async () =>
    (await api.request(getTaskRoute, { params: { ref: task.identifier } }))
      .description;
  return { editor, saved };
}

test("rich clipboard formatting is saved and shown when a task is reopened", async ({
  page,
}) => {
  const { editor, saved } = await taskEditor(page, "Release notes");
  const source = await page.context().newPage();
  await source.bringToFront();
  await source.setContent(`<article>${pageHtml}</article>`);
  await source.locator("article").evaluate((article) => {
    const range = document.createRange();
    range.selectNodeContents(article);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  await source.keyboard.press("ControlOrMeta+c");
  await page.bringToFront();
  await editor.press("ControlOrMeta+v");
  await source.close();
  await expect(editor.getByRole("heading", { name: "Runbook" })).toBeVisible();
  await expect(editor.getByRole("link", { name: "guide" })).toHaveAttribute(
    "href",
    "https://example.test/guide",
  );
  await expect.poll(saved).toBe(pageMarkdown);
  await page.reload();
  await expect(editor.getByRole("heading", { name: "Runbook" })).toBeVisible();
  await expect(editor.locator("li code")).toHaveText("status");
});

test("an image on the clipboard shows an editor message and leaves the text alone", async ({
  page,
}) => {
  const { editor, saved } = await taskEditor(page, "Image paste");
  await editor.evaluate((el) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(
      new File(["image"], "preview.png", { type: "image/png" }),
    );
    const event = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(event, "clipboardData", { value: clipboardData });
    el.dispatchEvent(event);
  });
  const notice = page.getByText("This editor cannot paste images or files.");
  await expect(notice).toBeVisible();
  await expect(notice).toHaveAttribute("aria-live", "polite");
  await expect(editor).toBeEmpty();
  expect(await saved()).toBe("");
});

test("Enter starts a language fence and Undo restores the typed fence", async ({
  page,
}) => {
  const { editor, saved } = await taskEditor(page, "Typed fence");
  await editor.pressSequentially("```sql");
  await editor.press("Enter");
  await expect(editor.locator("pre")).toHaveAttribute("data-params", "sql");
  await editor.press("ControlOrMeta+z");
  await expect(editor).toHaveText("```sql");
  await editor.press("Enter");
  await editor.pressSequentially("[x] SELECT 1;");
  await expect(editor.locator("pre")).toHaveText("[x] SELECT 1;");
  await expect.poll(saved).toBe("```sql\n[x] SELECT 1;\n```");
});

test("typed checklist markers set continued items and Undo restores the marker", async ({
  page,
}) => {
  const { editor, saved } = await taskEditor(page, "Typed checklist");
  await editor.pressSequentially("[] First");
  await editor.press("Enter");
  await editor.pressSequentially("- [x] ");
  const checked = editor.locator('li[data-checked="true"]');
  await expect(checked).toBeVisible();
  await editor.press("ControlOrMeta+z");
  await expect(editor.getByText("- [x]")).toBeVisible();
  await editor.press("Backspace");
  await editor.press("Space");
  await editor.pressSequentially("Second");
  await expect(checked).toContainText("Second");
  await editor.press("Enter");
  await editor.pressSequentially("- [ ] Third");
  await expect.poll(saved).toBe("- [ ] First\n- [x] Second\n- [ ] Third");
});

test("pasting right after moving the caret lands at the browser caret before selectionchange runs", async ({
  page,
}) => {
  const { editor, saved } = await taskEditor(page, "Paste after End");
  await editor.pressSequentially("The key is under the pot");
  await expect.poll(saved).toBe("The key is under the pot");
  await page.reload();
  await expect(editor).toHaveText("The key is under the pot");
  await page.evaluate(() => {
    let hold = true;
    document.addEventListener(
      "selectionchange",
      (event) => {
        if (hold) event.stopImmediatePropagation();
      },
      true,
    );
    document.addEventListener(
      "paste",
      () => {
        hold = false;
      },
      true,
    );
  });
  await editor.press("End");
  await editor.evaluate((node) => {
    const data = new DataTransfer();
    data.setData("text/plain", ".");
    node.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
    );
  });
  await expect(editor).toHaveText("The key is under the pot.");
  await expect.poll(saved).toBe("The key is under the pot.");
});
