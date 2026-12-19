import { createServer, type Server } from "node:http";
import { z } from "zod";

const requestSchema = z.object({ secret: z.string(), response: z.string() });

export type Verification = z.infer<typeof requestSchema>;

export interface SiteVerify {
  url: string;
  /** Every verification asked of this server, in order. */
  calls: Verification[];
  /** Forgets the calls so far, so the next test reads only its own. */
  reset(): void;
  close(): Promise<void>;
}

/**
 * Stands in for Cloudflare's siteverify. `accepts` judges each token; a request whose secret is
 * not `secret` is refused whatever its token, as Cloudflare refuses an unknown secret.
 */
export async function startSiteVerify({
  secret,
  accepts,
}: {
  secret: string;
  accepts: (token: string) => boolean;
}): Promise<SiteVerify> {
  const calls: Verification[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const call = requestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      calls.push(call);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ success: call.secret === secret && accepts(call.response) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("siteverify has no port");
  return {
    url: `http://127.0.0.1:${address.port}/siteverify`,
    calls,
    reset: () => {
      calls.length = 0;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
