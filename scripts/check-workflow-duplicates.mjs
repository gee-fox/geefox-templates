import { execFileSync } from "node:child_process";
import { workflowFingerprint } from "./workflow-fingerprint.mjs";

const revision = process.argv[2] ?? "HEAD";
const commit = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`], { encoding: "utf8" }).trim();
const entries = execFileSync("git", ["ls-tree", "-r", "-t", "-z", "--format=%(objectmode) %(path)", commit, "--", "templates/"],
  { encoding: "utf8" }).split("\0").filter(Boolean);
const modes = new Map(entries.map((entry) => [entry.slice(7), entry.slice(0, 6)]));
const files = [...modes.keys()].filter((file) => /^templates\/[a-z\d][a-z\d_-]{0,95}\/workflow\.gflow\.json$/i.test(file));

// Match GeeFox Desktop's workflowFingerprint. Keep the graph's order and coordinates
// because they can affect execution.
const existing = new Map();
const base = process.argv[3];
const previousIds = base ? new Set(execFileSync("git", ["ls-tree", "-d", "-r", "--name-only", base, "--", "templates/"],
  { encoding: "utf8" }).trim().split("\n").filter((path) => /^templates\/[^/]+$/.test(path)).map((path) => path.slice(10))) : null;
let invalid = false;
for (const [path, mode] of modes) {
  if (mode === "040000" && /^templates\/template-[a-f0-9]{64}$/i.test(path) &&
      modes.get(path + "/workflow.gflow.json") !== "100644") {
    console.error(`Missing regular workflow file: ${path}/workflow.gflow.json`);
    invalid = true;
  }
}
for (const file of files) {
  const workflow = JSON.parse(execFileSync("git", ["show", `${commit}:${file}`], {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  }));
  const { version, nodes, edges } = workflow;
  if (version !== "1.0" || !Array.isArray(nodes) || !Array.isArray(edges)) {
    throw new Error(`Invalid workflow in ${file}`);
  }
  const digest = workflowFingerprint(workflow);
  const templateId = file.split("/")[1];
  const manifestPath = `templates/${templateId}/manifest.json`;
  if (modes.get(manifestPath) !== "100644" || modes.get(file) !== "100644") throw new Error("Invalid regular template files in " + templateId);
  const manifest = JSON.parse(execFileSync("git", ["show", commit + ":" + manifestPath], { encoding: "utf8", maxBuffer: 8192 }));
  if (manifest.id !== templateId || (manifest.fingerprint !== undefined && manifest.fingerprint !== digest) ||
      (/^template-[a-f0-9]{64}$/i.test(templateId) && templateId !== "template-" + digest &&
       (manifest.fingerprint !== digest || previousIds && !previousIds.has(templateId)))) {
    console.error(`Invalid template ID or workflow fingerprint in ${manifestPath}`);
    invalid = true;
  }
  const first = existing.get(digest);
  if (first) {
    console.error(`Duplicate workflow: ${file} matches ${first}`);
    invalid = true;
  } else {
    existing.set(digest, file);
  }
}
if (invalid) process.exitCode = 1;
else console.log(`Checked ${files.length} templates for duplicate workflows.`);
