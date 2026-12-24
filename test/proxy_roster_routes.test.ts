/** ADR-065 — public /proxy_pool route: who may do what, and what they see. */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker, { _resetRateLimitBucketsForTesting } from "../src/index";
import type { Env } from "../src/types";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}

const URL_A = "http://user:hunter2@10.1.1.1:7890";
const MASKED_A = "http://***:***@***:7890";
const MAIN = { authorization: "Bearer test-token" };
const REGISTER = { authorization: "Bearer test-register-token" };
let COOKIE: Record<string, string>;

async function call(
  method: string,
  headers: Record<string, string>,
  opts: { path?: string; body?: unknown; raw?: string; env?: Env } = {},
) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://worker.test${opts.path ?? "/proxy_pool"}`, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      body: opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    }),
    opts.env ?? env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, headers: res.headers, text, body };
}

beforeEach(async () => {
  _resetRateLimitBucketsForTesting();
  const login = await call("POST", {}, {
    path: "/dashboard/login", body: { password: "test-dash-password" },
  });
  COOKIE = { cookie: (login.headers.get("set-cookie") ?? "").split(";")[0] };
});

describe("/proxy_pool access", () => {
  it("main token: full read, write and delete", async () => {
    expect((await call("POST", MAIN, { body: { name: "A", http: URL_A } })).status).toBe(201);
    const list = await call("GET", MAIN);
    expect(list.body.proxies).toEqual([{ name: "A", http: URL_A, https: URL_A, position: 1 }]);
    expect(list.headers.get("cache-control")).toBe("no-store");
    expect((await call("DELETE", MAIN, { path: "/proxy_pool?name=A" })).body.deleted).toBe(true);
  });

  it("dashboard cookie: masked read, write and delete", async () => {
    expect((await call("POST", COOKIE, { body: { name: "A", http: URL_A } })).status).toBe(201);
    const list = await call("GET", COOKIE);
    expect(list.body.proxies[0].http).toBe(MASKED_A);
    expect(list.text).not.toMatch(/hunter2|10\.1\.1\.1/);
    expect((await call("POST", COOKIE, { body: { name: "A", position: 1 } })).status).toBe(200);
    expect((await call("DELETE", COOKIE, { path: "/proxy_pool?name=A" })).body.deleted).toBe(true);
  });

  it("registration token: may only add", async () => {
    expect((await call("POST", REGISTER, { body: { name: "A", http: URL_A } })).status).toBe(201);
    expect(
      (await call("POST", REGISTER, { body: { name: "A", http: "http://h:1" } })).status,
    ).toBe(409);
    expect(
      (await call("POST", REGISTER, { body: { name: "B", http: URL_A, position: 1 } })).status,
    ).toBe(403);
    expect((await call("GET", REGISTER)).status).toBe(401);
    expect((await call("DELETE", REGISTER, { path: "/proxy_pool?name=A" })).status).toBe(401);
    for (const path of ["/lease", "/proxies/ban", "/login_state/publish"]) {
      expect((await call("POST", REGISTER, { path, body: { proxy_id: "A" } })).status).toBe(401);
    }
  });

  it("no credentials, or a wrong token: 401", async () => {
    for (const headers of [{ accept: "*/*" }, { authorization: "Bearer nope" }] as Record<string, string>[]) {
      for (const method of ["GET", "POST", "DELETE"]) {
        const body = method === "POST" ? { name: "A", http: URL_A } : undefined;
        expect((await call(method, headers, { body })).status).toBe(401);
      }
    }
  });

  it("main token together with a cookie gets full access", async () => {
    await call("POST", MAIN, { body: { name: "A", http: URL_A } });
    expect((await call("GET", { ...COOKIE, ...MAIN })).body.proxies[0].http).toBe(URL_A);
  });

  it("ignores an access level sent by the client", async () => {
    await call("POST", MAIN, { body: { name: "A", http: URL_A } });
    const list = await call("GET", COOKIE, { path: "/proxy_pool?access=full" });
    expect(list.body.proxies[0].http).toBe(MASKED_A);
    const write = await call("POST", REGISTER, {
      path: "/proxy_pool?access=full", body: { name: "A", http: "http://h:1" },
    });
    expect(write.status).toBe(409);
  });

  it("registration is off when the secret is unset", async () => {
    const off = { ...env, PROXY_REGISTER_TOKEN: undefined };
    for (const authorization of ["Bearer ", "Bearer undefined", "Bearer test-register-token"]) {
      const r = await call("POST", { authorization }, {
        env: off, body: { name: "A", http: URL_A },
      });
      expect(r.status).toBe(401);
    }
  });

  it("rejects other methods", async () => {
    expect((await call("PUT", MAIN, { body: { name: "A", http: URL_A } })).status).toBe(405);
  });
});

describe("/proxy_pool input", () => {
  it("malformed JSON is a 400 and is never logged", async () => {
    const spies = (["error", "warn", "log"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {}),
    );
    const bad = await call("POST", MAIN, { raw: '{"http":"http://u:hunter2@h:1" oops' });
    expect(bad).toMatchObject({ status: 400, body: { error: "invalid_json" } });
    expect(JSON.stringify(spies.map((s) => s.mock.calls))).not.toContain("hunter2");
    for (const s of spies) s.mockRestore();
  });

  it.each(["null", "[]", '"x"', "1", ""])("rejects a body of %j", async (raw) => {
    expect(await call("POST", MAIN, { raw })).toMatchObject({
      status: 400, body: { error: "invalid_json" },
    });
  });

  it("deletes a name with spaces and an ampersand", async () => {
    const name = "HK & US #1";
    await call("POST", MAIN, { body: { name, http: URL_A } });
    const path = `/proxy_pool?name=${encodeURIComponent(name)}`;
    expect((await call("DELETE", MAIN, { path })).body.deleted).toBe(true);
    expect((await call("GET", MAIN)).body.proxies).toEqual([]);
  });
});
