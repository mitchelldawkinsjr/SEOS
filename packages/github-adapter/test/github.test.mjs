import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  createGithubOutboxPublisher,
  createLiveGithubAdapter,
  createMockGithubAdapter,
  verifyGithubWebhookSignature,
} from "../src/index.mjs";

test("E08/E17: unauthorized approval rejected; comment publish deduped", async () => {
  const gh = createMockGithubAdapter();
  const denied = await gh.verifyHumanApproval({ actor: "agent:bot" });
  assert.equal(denied.ok, false);
  const ok = await gh.verifyHumanApproval({ actor: "owner", roles: ["owner"] });
  assert.equal(ok.ok, true);

  const first = await gh.publishEpicComment({
    epicRef: "epic_1",
    body: "hello <!-- seos:event:evt1 -->",
    dedupeKey: "evt1",
  });
  const second = await gh.publishEpicComment({
    epicRef: "epic_1",
    body: "hello <!-- seos:event:evt1 -->",
    dedupeKey: "evt1",
  });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(gh.listComments().length, 1);
});

test("outbox publisher posts github.comment payloads once", async () => {
  const gh = createMockGithubAdapter();
  const publish = createGithubOutboxPublisher(gh);
  const payload = {
    epicId: "epic_9",
    eventId: "evt_9",
    summary: "Contract ready",
    marker: "<!-- seos:event:evt_9 -->",
  };
  await publish(payload, { kind: "github.comment", dedupe_key: "handoff:evt_9" });
  await publish(payload, { kind: "github.comment", dedupe_key: "handoff:evt_9" });
  assert.equal(gh.listComments().length, 1);
  assert.match(gh.listComments()[0].body, /Contract ready/);
});

test("GitHub webhook HMAC verifies with timing-safe compare", () => {
  const secret = "test-secret";
  const body = Buffer.from('{"zen":"ok"}');
  const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  assert.equal(verifyGithubWebhookSignature(body, sig, secret), true);
  assert.equal(verifyGithubWebhookSignature(body, "sha256=deadbeef", secret), false);
  const live = createLiveGithubAdapter({ token: "x", webhookSecret: secret });
  assert.equal(live.verifyWebhookSignature(body, sig), true);
});

test("A4 mock project sync + Ready reconcile is schedule-only", async () => {
  const gh = createMockGithubAdapter();
  const meta = await gh.getProject();
  assert.equal(meta.ok, true);
  assert.ok(meta.project.fields["SEOS Gate"]);

  const sync = await gh.syncEpicToProject({
    epicId: "epic_42",
    githubIssueRef: "mitchelldawkinsjr/seos-v2-sandbox#1",
    gate: "Ready",
    approval: "none",
  });
  assert.equal(sync.ok, true);
  assert.equal(sync.item.seosJob, "epic_42");

  const again = await gh.syncEpicToProject({
    epicId: "epic_42",
    githubIssueRef: "mitchelldawkinsjr/seos-v2-sandbox#1",
    gate: "Ready",
  });
  assert.equal(again.created, false);

  const recon = await gh.reconcileProject();
  assert.equal(recon.ok, true);
  assert.equal(recon.schedulingRequests.length, 1);
  assert.equal(recon.schedulingRequests[0].authorizesApproval, false);
  assert.equal(recon.schedulingRequests[0].intent, "schedule");
});

test("outbox publisher handles github.project kind", async () => {
  const gh = createMockGithubAdapter();
  const publish = createGithubOutboxPublisher(gh);
  const result = await publish(
    {
      kind: "github.project",
      epicId: "epic_p",
      githubIssueRef: "owner/repo#9",
      gate: "Draft",
    },
    { kind: "github.project", dedupe_key: "project:epic_p" }
  );
  assert.equal(result.ok, true);
  assert.equal((await gh.listProjectItems()).items.length, 1);
});

test("directed improvement compare requires actual sole commit evidence and untruncated files",async()=>{
  const start="a".repeat(40),head="b".repeat(40);
  const fixture={status:"ahead",ahead_by:1,behind_by:0,total_commits:1,merge_base_commit:{sha:start},commits:[{sha:head,parents:[{sha:start}]}],files:[{filename:"src/new.js",status:"renamed",previous_filename:"src/old.js"}]};
  let body=fixture;
  const github=createLiveGithubAdapter({token:"fixture",fetchImpl:async()=>new Response(JSON.stringify(body),{status:200,headers:{"Content-Type":"application/json"}})});
  const got=await github.compareImprovementCommits("o/r",start,head);
  assert.equal(got.commitSha,head);assert.deepEqual(got.parents,[start]);assert.equal(got.files[0].previousPath,"src/old.js");
  for(const patch of [{total_commits:2},{commits:[]},{files:Array.from({length:300},()=>fixture.files[0])}]){
    body={...fixture,...patch};
    assert.equal((await github.compareImprovementCommits("o/r",start,head)).ok,false);
  }
});
