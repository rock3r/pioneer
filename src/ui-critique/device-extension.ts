import { request } from "node:http";
import { critiqueTools } from "./tools.js";

/**
 * Pi extension that runs inside the actor sandbox. It forwards each tool call to the controller's
 * gateway and has no other authority.
 */

interface PiToolReply {
  readonly content: readonly (
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  )[];
  readonly details: Record<string, never>;
}

interface GatewayReply {
  readonly text: string;
  readonly isError: boolean;
  readonly image?: { readonly data: string; readonly mimeType: string };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

export default function registerDeviceTools(pi: { registerTool(definition: unknown): void }): void {
  const port = Number(required("PIONEER_UI_CRITIQUE_PORT"));
  const token = required("PIONEER_UI_CRITIQUE_TOKEN");
  const role = required("PIONEER_UI_CRITIQUE_ROLE") === "director" ? "director" : "reviewer";

  // node:http ignores proxy settings, which is what a direct loopback grant needs.
  const call = async (tool: string, args: unknown, vision: boolean): Promise<GatewayReply> =>
    await new Promise((resolve, reject) => {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port,
          path: "/call",
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.once("error", reject);
          response.once("end", () => {
            if (response.statusCode !== 200) {
              reject(new Error(`The device gateway answered ${response.statusCode}`));
              return;
            }
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as GatewayReply);
          });
        },
      );
      outgoing.once("error", reject);
      outgoing.end(JSON.stringify({ tool, args, vision }));
    });

  for (const { name, description, parameters } of critiqueTools(role)) {
    pi.registerTool({
      name,
      label: name.replaceAll("_", " "),
      description,
      parameters,
      async execute(
        _id: string,
        args: unknown,
        _signal: unknown,
        _update: unknown,
        context?: { readonly model?: { readonly input?: readonly string[] } },
      ): Promise<PiToolReply> {
        const vision = context?.model?.input?.includes("image") ?? true;
        const reply = await call(name, args ?? {}, vision);
        // Pi marks a tool result as failed when execute throws.
        if (reply.isError) throw new Error(reply.text);
        return {
          content: [
            { type: "text", text: reply.text },
            ...(reply.image === undefined ? [] : [{ type: "image" as const, ...reply.image }]),
          ],
          details: {},
        };
      },
    });
  }
}
