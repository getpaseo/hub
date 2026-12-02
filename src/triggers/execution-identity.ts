import { createHash } from "node:crypto";

export const HUB_TRIGGER_EXECUTION_ENV = "PASEO_HUB_TRIGGER_EXECUTION_V1";

export function triggerExecutionDigest(revision: {
  contentHash: string;
  normalizedConfiguration: unknown;
}) {
  const canonical = JSON.stringify(
    [revision.contentHash, revision.normalizedConfiguration],
    (_, value: unknown) => {
      if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(
        Object.entries(value).sort(([left], [right]) => {
          if (left === right) return 0;
          return left < right ? -1 : 1;
        }),
      );
    },
  );
  return createHash("sha256").update(canonical).digest("hex");
}
