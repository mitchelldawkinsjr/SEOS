import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishBoard } from "../src/publish.mjs";
import { writeHandoff, readHandoff } from "../src/handoff.mjs";
import { renderBoardHtml } from "../src/template.mjs";

describe("it-bridge publish", () => {
  it("renders a board with actions", () => {
    const html = renderBoardHtml({
      kind: "launch",
      title: "Launch A",
      launchId: "launch_1",
      epicId: "epic_1",
    });
    assert.match(html, /It\.action/);
    assert.match(html, /Accept \/ continue/);
    assert.match(html, /launch_1/);
  });

  it("writes html without calling it when --no-publish", () => {
    const dir = mkdtempSync(join(tmpdir(), "seos-it-"));
    const result = publishBoard(
      {
        kind: "launch",
        id: "launch_test_abc",
        epicId: "epic_x",
        summary: "probe",
      },
      {
        publish: false,
        env: { SEOS_IT_BOARD_DIR: dir, SEOS_IT_BASE_URL: "http://127.0.0.1:4700" },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.published, false);
    assert.equal(existsSync(result.filePath), true);
    const html = readFileSync(result.filePath, "utf8");
    assert.match(html, /probe/);
    assert.match(result.url, /\/p\/seos-launch-/);
  });

  it("writes and reads handoff", () => {
    const path = join(mkdtempSync(join(tmpdir(), "seos-handoff-")), "it-handoff.json");
    const { record } = writeHandoff(
      {
        launchId: "launch_9",
        epicId: "epic_9",
        workerId: "mac-1",
        phase: "claimed",
      },
      { path, env: { SEOS_IT_BASE_URL: "http://127.0.0.1:4700" } },
    );
    assert.equal(record.pages.launch.includes("/p/seos-launch-"), true);
    const again = readHandoff({ path });
    assert.equal(again.launchId, "launch_9");
  });
});
