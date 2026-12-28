def cell: tostring | @html | gsub("[\r\n]"; " ") | gsub("\\|"; "&#124;");
def line: if length == 7 then . + [""] else . end | "| " + join(" | ") + " |";
def link: "[\(.name)](\(.html_url))";
[inputs | {name: (input_filename | split("/")[-2] | sub("^counts-[0-9]+-"; "")), rows: .}] as $reports |
[$api[0].jobs[] | select(.name | test("^(normal|slow)-"))] as $jobs |
(["Test", "File", "Ran", "Failed", "Speed", "First error line", "Job", "Over 70% of timeout"] | line),
(["---", "---", "---", "---", "---", "---", "---", "---"] | line),
($jobs[] as $job | ($reports | map(select(.name == $job.name))[0]) as $report |
  select($job.conclusion != "success" or $report == null) |
  [($job.conclusion // $job.status), "", 0, 0, ($job.name | split("-")[0]),
   (if $report.rows == null or $report.rows == [] then ([$job.steps[]? | select(.name == "Run tests") | .conclusion][0] // "Tests did not start") + " / No test results" else "See job status" end), ($job | link)] | line),
(select(($jobs | length | tostring) != env.EXPECTED) | ["Missing jobs", "", 0, 0, "", "Expected " + env.EXPECTED + " jobs", ""] | line),
([$jobs[] as $job | $reports[] | select(.name == $job.name) | .rows[] + {speed: ($job.name | split("-")[0]), job: ($job | link)}] |
  group_by([.file, .test, .speed])[] |
  [(.[0].test | cell), (.[0].file // "" | cell), (map(.ran) | add), (map(.failed) | add), .[0].speed,
   (map(.error | select(length > 0))[0] // "" | cell), (map(.job) | unique | join(", ")),
   (map(select(.ran == 1 and .duration >= 0 and .timeout > 0)) | max_by(.duration) | if . and .duration * 10 > .timeout * 7 then "\(.duration | round) / \(.timeout) ms" else "" end)] | line)
