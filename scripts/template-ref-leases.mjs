import { execFile } from "node:child_process";
import { promisify } from "node:util";

const runGit = promisify(execFile);
const managedRef = /^refs\/heads\/geefox-(?:(?:community|review)-[a-f0-9]{64}|update-[a-z0-9][a-z0-9_-]{0,95})$/i;

export function leasedDeleteArgs(remote, refs) {
  if (!refs.length || refs.some((item) => !managedRef.test(item.ref) || !/^[a-f0-9]{40}$/.test(item.sha)))
    throw new Error("Invalid branch lease");
  return ["push", "--no-verify", "--atomic", ...refs.map((item) => "--force-with-lease=" + item.ref + ":" + item.sha),
    remote, ...refs.map((item) => ":" + item.ref)];
}

export async function deleteFromRepository(repoName, refs) {
  if (!/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]+$/i.test(repoName) ||
      repoName.toLowerCase() !== process.env.GITHUB_REPOSITORY?.toLowerCase() || !process.env.GITHUB_TOKEN)
    throw new Error("Can only remove verified refs from the workflow's own repository");
  const url = "https://github.com/" + repoName + ".git";
  const auth = Buffer.from("x-access-token:" + process.env.GITHUB_TOKEN).toString("base64");
  await runGit("git", leasedDeleteArgs(url, refs), { env: { ...process.env, GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http." + url + ".extraheader",
    GIT_CONFIG_VALUE_0: "Authorization: Basic " + auth }, timeout: 60000 });
}
