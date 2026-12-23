import { afterEach, describe, expect, it } from "vitest";
import { startToolGateway, type ToolGateway } from "./gateway.js";

let gateway: ToolGateway | undefined;
afterEach(async () => {
  await gateway?.close();
});

async function post(body: string, token: string, extra: RequestInit = {}): Promise<Response> {
  return await fetch(`http://127.0.0.1:${gateway?.port}/call`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body,
    ...extra,
  });
}

describe("tool gateway", () => {
  it("serves only authenticated, well-formed calls and runs them one at a time", async () => {
    let active = 0;
    let peak = 0;
    gateway = await startToolGateway(async (tool, args) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { text: `${tool}:${JSON.stringify(args)}`, isError: false };
    });
    const call = JSON.stringify({ tool: "look", args: {}, vision: true });
    expect((await post(call, "wrong")).status).toBe(401);
    expect((await post("{", gateway.token)).status).toBe(400);
    expect((await post(`"${"x".repeat(300_000)}"`, gateway.token)).status).toBe(413);
    const replies = await Promise.all([post(call, gateway.token), post(call, gateway.token)]);
    expect(await replies[0]?.json()).toEqual({ text: "look:{}", isError: false });
    expect(peak).toBe(1);
  });

  it("refuses a model that cannot see images", async () => {
    gateway = await startToolGateway(async () => ({ text: "", isError: false }));
    const response = await post(
      JSON.stringify({ tool: "look", args: {}, vision: false }),
      gateway.token,
    );
    expect(await response.json()).toMatchObject({ isError: true });
    expect(gateway.blindModel()).toBe(true);
  });
});
