import test from "node:test";
import assert from "node:assert/strict";
import { collectAttention, createNotifier, formatSlackMessage } from "../../src/v2/notify.mjs";

const NOW = Date.parse("2026-12-02T21:00:00Z");
const ago = (m) => new Date(NOW - m * 60_000).toISOString();
const PR = "https://github.com/o/r/pull/30";

function fakeStore(over = {}) {
  const notices = new Set();
  return {
    notices,
    listWorkstreams: () => [
      { id: "w1", key: "M", role: "implementer", state: "waiting_human", epicId: "e1", prRef: PR, updatedAt: ago(5) },
      { id: "w2", key: "Q", role: "implementer", state: "awaiting_merge", epicId: "e1", prRef: "https://github.com/o/r/pull/33", githubIssueRef: "o/r#20" },
      { id: "w3", key: "W", role: "reviewer", state: "awaiting_merge", epicId: "e1", prRef: PR },
      { id: "w4", key: "P", role: "implementer", state: "running", epicId: "e1" },
    ],
    latestReviewVerdict: (id) => (id === "w1" ? { accepted: false } : { accepted: true, reviewerWorkstreamId: "w3" }),
    getWorkstream: (id) => ({ w3: { key: "W" } })[id] || null,
    listRemoteLaunches: ({ state }) =>
      state === "failed"
        ? [
            { id: "l1", workstreamId: "w4", epicId: "e1", updatedAt: ago(2), result: { code: "no_changes", message: "nothing committed" } },
            { id: "l0", workstreamId: "w4", epicId: "e1", updatedAt: ago(120), result: { code: "timeout" } },
          ]
        : [
            { id: "l2", workstreamId: "w4", claimedBy: "mac-1", heartbeatAt: ago(10) },
            { id: "l3", workstreamId: "w4", claimedBy: "mac-2", heartbeatAt: ago(0.5) },
          ],
    listEpics: () => [{ id: "e1", title: "Lead engine" }],
    getEpic: () => ({ id: "e1", objective: "", plans: [] }),
    listEventsByType: () => [],
    hasNotice: (k) => notices.has(k),
    recordNotice: (k) => notices.add(k),
    ...over,
  };
}

test("collects only actionable items, with links", () => {
  const items = collectAttention({ store: fakeStore(), consoleUrl: "http://cp:8042", now: NOW });
  const kinds = items.map((i) => `${i.kind}`).sort();
  assert.deepEqual(kinds, ["failed", "human", "ready", "stalled"]);
  const ready = items.find((i) => i.kind === "ready");
  assert.match(ready.text, /\[Q\] ready to merge.*pull\/33\|PR #33.*approved by \[W\].*issues\/20/);
  assert.match(items.find((i) => i.kind === "human").text, /\[M\] waiting on you.*repair limit.*http:\/\/cp:8042\/epics\/e1/);
  assert.match(items.find((i) => i.kind === "failed").text, /no_changes/); // old timeout skipped
  assert.match(items.find((i) => i.kind === "stalled").text, /mac-1/); // fresh heartbeat skipped
});

test("sends one grouped message, never repeats, retries after a failed post", async () => {
  const store = fakeStore();
  const posts = [];
  let fail = true;
  const fetchImpl = async (url, init) => {
    if (fail) return { ok: false, status: 500 };
    posts.push(JSON.parse(init.body));
    return { ok: true };
  };
  const n = createNotifier({ store, webhookUrl: "https://hooks.example/x", fetchImpl, log: { log() {}, error() {} } });
  const r1 = await n.runOnce();
  assert.equal(r1.ok, false);
  assert.equal(store.notices.size, 0, "nothing recorded when Slack refuses");
  fail = false;
  await n.runOnce();
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /^SEOS: \d+ items need attention/);
  await n.runOnce();
  assert.equal(posts.length, 1, "same items are not sent twice");
  assert.equal(JSON.stringify(n.status()).includes("hooks.example"), false, "webhook URL never exposed");
});

test("kind filter, disabled without URL, overflow line", async () => {
  const store = fakeStore();
  const posts = [];
  const fetchImpl = async (u, init) => (posts.push(JSON.parse(init.body)), { ok: true });
  await createNotifier({ store, webhookUrl: "https://h/x", kinds: ["ready"], fetchImpl, log: { log() {} } }).runOnce();
  assert.equal(posts[0].text.split("\n").length, 2);
  assert.equal((await createNotifier({ store, webhookUrl: "", fetchImpl }).runOnce()).reason, "disabled");
  const many = Array.from({ length: 20 }, (_, i) => ({ text: `x${i}` }));
  assert.match(formatSlackMessage(many).text, /and 5 more/);
});
