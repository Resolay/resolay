import { afterAll, aroundEach, expect, inject } from "vitest";
import { installConnectionPermits } from "./connection-permits.ts";
import { runInTestPoolScope, startFilePoolScope } from "./database.ts";

installConnectionPermits(inject("postgresAdminUrl"));

afterAll(startFilePoolScope(expect.getState().testPath ?? "test file"));
aroundEach((runTest, { task }) => runInTestPoolScope(task.fullName, runTest));
