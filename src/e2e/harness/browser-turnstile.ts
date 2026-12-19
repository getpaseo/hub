import { createServer, type Server } from "node:http";
import { readTurnstile } from "../../auth/turnstile.js";
import type { Turnstile } from "../../auth/turnstile.js";

/** The one token the stand-in siteverify accepts; the browser journey's widget hands it out. */
const HUMAN_TOKEN = "e2e-human";

export interface BrowserTurnstile {
  /** What the auth server is given: Turnstile when the environment asks for it, nothing when not. */
  authOptions: { turnstile?: Turnstile };
  close(): Promise<void>;
}

/**
 * Turnstile as the instance environment configures it, checked against a siteverify that runs
 * here instead of at Cloudflare. Nothing runs when the environment leaves Turnstile off.
 */
export async function startBrowserTurnstile(
  environment: Record<string, string | undefined>,
): Promise<BrowserTurnstile> {
  const configured = readTurnstile(environment);
  if (configured === undefined) return { authOptions: {}, close: () => Promise.resolve() };
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const success =
        typeof body === "object" &&
        body !== null &&
        "response" in body &&
        body.response === HUMAN_TOKEN;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ success }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("siteverify has no port");
  return {
    authOptions: {
      turnstile: { ...configured, siteVerifyUrl: `http://127.0.0.1:${address.port}/siteverify` },
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
