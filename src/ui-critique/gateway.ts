import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { isRecord } from "../deep-review/validate.js";
import type { ToolResult } from "./session.js";

export interface ToolGateway {
  readonly port: number;
  readonly token: string;
  /** True once a model without image input has called a tool. */
  blindModel(): boolean;
  close(): Promise<void>;
}

const MAXIMUM_REQUEST_BYTES = 256 * 1024;

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes <= MAXIMUM_REQUEST_BYTES) chunks.push(chunk);
    // Drain a slightly large body so the caller can read the refusal, and cut off an endless one.
    if (bytes > 8 * MAXIMUM_REQUEST_BYTES) request.destroy();
  }
  return bytes > MAXIMUM_REQUEST_BYTES ? undefined : Buffer.concat(chunks).toString("utf8");
}

/**
 * The only route from a sandboxed reviewer to the running app. It accepts named tool calls, never
 * commands, and serves them one at a time.
 */
export async function startToolGateway(
  handle: (tool: string, args: Record<string, unknown>) => Promise<ToolResult>,
): Promise<ToolGateway> {
  const token = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${token}`);
  let blind = false;
  let queue: Promise<unknown> = Promise.resolve();

  const server = createServer(async (request, response) => {
    const reply = (status: number, body: object): void => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    try {
      const supplied = Buffer.from(request.headers.authorization ?? "");
      const authorized = supplied.length === expected.length && timingSafeEqual(supplied, expected);
      if (!authorized) return reply(401, {});
      if (request.method !== "POST" || request.url !== "/call") return reply(404, {});
      const body = await readBody(request);
      if (body === undefined) return reply(413, {});
      let message: unknown;
      try {
        message = JSON.parse(body);
      } catch {
        return reply(400, {});
      }
      if (!isRecord(message) || typeof message.tool !== "string" || !isRecord(message.args)) {
        return reply(400, {});
      }
      if (message.vision !== true) {
        blind = true;
        return reply(200, {
          text: "This model cannot see images, so it cannot review a user interface. Stop now.",
          isError: true,
        });
      }
      const { tool, args } = message;
      const result = queue.then(async () => await handle(tool, args));
      queue = result.catch(() => {});
      reply(200, await result);
    } catch {
      if (!response.headersSent) reply(500, {});
    }
  });
  const listen = async (): Promise<number> => {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    return (server.address() as AddressInfo).port;
  };
  let port = await listen();
  // The Linux sandbox reserves this port for its proxy relay.
  while (port === 3128) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    port = await listen();
  }
  return {
    port,
    token,
    blindModel: () => blind,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await queue;
    },
  };
}
