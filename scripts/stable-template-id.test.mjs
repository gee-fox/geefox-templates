import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

test("a changed workflow keeps its published path, while new mismatched IDs and duplicate contents fail", () => {
  const cwd = mkdtempSync(join(tmpdir(), "geefox-template-check-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  const checker = fileURLToPath(new URL("./check-workflow-duplicates.mjs", import.meta.url));
  const check = (base) => spawnSync(process.execPath, [checker, "HEAD", base], { cwd, encoding: "utf8" });
  function write(id, flow) {
    const dir = join(cwd, "templates", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "workflow.gflow.json"), JSON.stringify(flow));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ id, fingerprint: workflowFingerprint(flow) }));
  }
  function commit() { git("add", "--", "templates"); git("commit", "-qm", "fixture"); return git("rev-parse", "HEAD"); }
  try {
    git("init", "-q");
    const a = { version: "1.0", nodes: [{ id: "first" }], edges: [] };
    const b = { ...a, nodes: [{ id: "second" }] };
    const id = "template-" + workflowFingerprint(a);
    write(id, a); const first = commit();
    write(id, b); const second = commit();
    assert.equal(check(first).status, 0);
    write("template-" + workflowFingerprint(b), b); commit();
    assert.match(check(second).stderr, /Duplicate workflow/);
    write("template-" + workflowFingerprint(b), a); commit();
    assert.match(check(second).stderr, /Invalid template ID/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
