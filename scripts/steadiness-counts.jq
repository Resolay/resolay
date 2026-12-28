def row($file; $name; $ran; $failed; $error):
  {file: $file, test: $name, ran: (if $ran then 1 else 0 end), failed: (if $failed then 1 else 0 end), error: ($error // "")};
def browser($parents):
  (.specs[]? as $spec | $spec.tests[] as $test | ($test.results[0] // {}) as $result |
    row("apps/web/e2e/" + $spec.file; ([$test.projectName] + $parents + [$spec.title] | join(" / "));
        ($result.status | IN(null, "skipped", "interrupted") | not); $test.status == "unexpected";
        (if $test.status == "unexpected" then $result.error.message // $result.error.value else null end)) + {duration: $result.duration, timeout: $test.timeout}),
  (.suites[]? | browser($parents + [.title]));
[inputs | if has("testResults") then
  .testResults[] as $file | ($file.name | ltrimstr(env.GITHUB_WORKSPACE + "/")) as $path |
  ($file.assertionResults[] | row($path; .fullName; (.status | IN("passed", "failed")); .status == "failed"; .failureMessages[0]) + {duration, timeout: .meta.timeout}),
  (select($file.message != "") | row($path; "File error"; false; false; $file.message))
else
  (.suites[] | browser([])), (.errors[] | row(null; "Runner error"; false; false; .message // .value))
end]
