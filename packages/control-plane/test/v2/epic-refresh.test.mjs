import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createV2Router } from "../../src/v2/routes.mjs";
import { createMockGithubAdapter } from "@seos/github-adapter";

const BODY_V1 = "### M1 — Build\n- [ ] Schema\n### M2 — Ship\n- [ ] Deploy\n";
const BODY_V2 = "### M1 — Build\n- [x] Schema\n### M2 — Ship\n- [ ] Deploy\n### M3 — Grow\n- [ ] Pilot\n";

async function call(router, method, pathname, body = {}, headers = {}) {
  let out = null;
  const res = {};
  const req = { method, headers };
  await router.handle(req, res, {
    pathname,
    readBody: async () => body,
    send: (_res, status, json) => {
      out = { status, json };
      return true;
    },
  });
  return out;
}

test("epic refreshes milestones from its GitHub issue: button and issues.edited webhook", async () => {
  const dir = mkdtempSync(join(tmpdir(), "seos-refresh-"));
  const github = createMockGithubAdapter();
  const router = createV2Router({ dataDir: dir, github });
  try {
    const epic = router.store.createEpic({ title: "Epic", objective: BODY_V1, repoFullName: "o/r", githubIssueRef: "o/r#1" });
    const ms = async () => (await call(router, "GET", `/v1/epics/${epic.id}/milestones`)).json.milestones;
    assert.deepEqual((await ms()).map((m) => m.id), ["M1", "M2"]);

    // Button path: reads the issue through the adapter.
    github.setIssue("o/r#1", { title: "Epic v2", body: BODY_V2 });
    const r = await call(router, "POST", `/v1/epics/${epic.id}/refresh`);
    assert.equal(r.status, 200);
    assert.equal(r.json.changed, true);
    assert.deepEqual(r.json.milestones.map((m) => [m.id, m.status]), [["M1", "done"], ["M2", "not_started"], ["M3", "not_started"]]);
    assert.equal(router.store.getEpic(epic.id).title, "Epic v2");
    assert.equal((await call(router, "POST", `/v1/epics/${epic.id}/refresh`)).json.changed, false);

    // Webhook path: issue edited on GitHub.
    const wh = await call(
      router,
      "POST",
      "/v1/webhooks/github",
      { action: "edited", repository: { full_name: "o/r" }, issue: { number: 1, title: "Epic v2", body: BODY_V1 }, sender: { login: "owner" } },
      { "x-github-event": "issues", "x-github-delivery": "d-1" }
    );
    assert.ok([200, 202].includes(wh.status), JSON.stringify(wh));
    assert.deepEqual(wh.json.refreshed, [true]);
    assert.deepEqual((await ms()).map((m) => m.id), ["M1", "M2"]);

    // No linked issue → clear error, nothing changed.
    const lone = router.store.createEpic({ title: "Lone", objective: BODY_V1 });
    assert.equal((await call(router, "POST", `/v1/epics/${lone.id}/refresh`)).status, 409);
  } finally {
    router.boardSync?.stop?.();
    router.autoScheduler?.stop?.();
    router.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
