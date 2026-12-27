import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { stopLaunchGroup } from "../../src/ws1-pause/worker.mjs";

test("stopLaunchGroup kills an unregistered detached grandchild within one heartbeat", { timeout: 5000 }, async (t) => {
  const launch = spawn(process.execPath, ["-e", `
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true, stdio: "ignore"
    });
    console.log(child.pid);
  `], { detached: true });
  t.after(() => launch.kill("SIGKILL"));
  const [data] = await once(launch.stdout, "data");
  const pid = Number(data);
  assert.ok(pid > 0);
  t.after(() => {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  });
  assert.ok(isAlive(pid));
  const deadline = performance.now() + 1000;
  stopLaunchGroup(launch.pid);
  while (isAlive(pid) && performance.now() < deadline) await sleep(10);
  assert.equal(isAlive(pid), false, "detached grandchild survived pause");
});

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}
