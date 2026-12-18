import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldReportWebError } from "../src/lib/playFailure.ts";

test("only decode / unsupported errors, online, and not right after unlocking", () => {
  assert.equal(shouldReportWebError({ code: 3, online: true, msSinceVisible: 60_000 }), true);
  assert.equal(shouldReportWebError({ code: 4, online: true, msSinceVisible: 60_000 }), true);
  assert.equal(shouldReportWebError({ code: 2, online: true, msSinceVisible: 60_000 }), false);
  assert.equal(shouldReportWebError({ code: 4, online: false, msSinceVisible: 60_000 }), false);
  assert.equal(shouldReportWebError({ code: 4, online: true, msSinceVisible: 5_000 }), false);
  assert.equal(shouldReportWebError({ code: undefined, online: true, msSinceVisible: 60_000 }), false);
});
