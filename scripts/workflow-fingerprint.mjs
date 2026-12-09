import { createHash } from "node:crypto";

// This is the same public GFlow fingerprint used by GeeFox Desktop. Graph order
// and node positions can affect execution.
export function workflowFingerprint({ version, inputs, stateSchema, nodes, edges }) {
  const normalized = JSON.stringify([version, inputs ?? [], stateSchema ?? [], nodes, edges], (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value);
  return createHash("sha256").update(normalized).digest("hex");
}
