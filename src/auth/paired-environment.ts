/**
 * Reads two environment variables that only work together. Both blank is off; one blank is a
 * mistake worth stopping startup for, because half a pair would switch a feature on that can
 * never work.
 */
export function readPairedEnvironment(
  environment: Record<string, string | undefined>,
  names: { first: string; second: string },
): { first: string; second: string } | undefined {
  const first = environment[names.first]?.trim() ?? "";
  const second = environment[names.second]?.trim() ?? "";
  if (first.length === 0 && second.length === 0) return undefined;
  if (first.length === 0 || second.length === 0) {
    throw new Error(`${names.first} and ${names.second} must be supplied together`);
  }
  return { first, second };
}
