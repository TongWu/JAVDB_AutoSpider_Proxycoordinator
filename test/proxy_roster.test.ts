/** ADR-065 — proxy roster storage inside the RunnerRegistry DO. */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { isValidProxyUrl, maskProxyUrl, MAX_ROSTER_SIZE, ProxyRoster } from "../src/proxy_roster";
import type { Env } from "../src/types";

declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}

const U1 = "http://user:hunter2@10.1.1.1:7890";
const U2 = "http://user:hunter2@10.2.2.2:7890";

function stub() {
  return env.RUNNER_REGISTRY_DO!.get(env.RUNNER_REGISTRY_DO!.idFromName("runners"));
}

async function call(method: string, query: string, body?: unknown) {
  const r = await stub().fetch(`https://do/do/proxy_pool?${query}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, headers: r.headers, body: (await r.json()) as any };
}
const post = (body: unknown, access = "full") => call("POST", `access=${access}`, body);
const list = (access = "full") => call("GET", `access=${access}`);
const names = async () => (await list()).body.proxies.map((p: any) => p.name);

async function seenNames(): Promise<string[]> {
  const r = await stub().fetch("https://do/do/proxies_seen");
  return ((await r.json()) as any).proxies.map((p: any) => p.name);
}

describe("isValidProxyUrl", () => {
  it.each([
    "http://1.2.3.4:7890", "https://h.example:443", "http://u:p%40ss@h:80",
    "socks5://u:p@h:1080", "http://[2001:db8::1]:8080",
  ])("accepts %s", (u) => expect(isValidProxyUrl(u)).toBe(true));

  it.each([
    "", "1.2.3.4:7890", "ftp://h:21", "http://h", "http://h:0", "http://h:65536",
    "http://u:p@ss@h:80", "http://h:80/path", "http://h :80", "http://h:80\n",
    "http://" + "h".repeat(2048) + ":80",
    // Well-formed at a glance, but not usable as a URL.
    "http://1.2.3.999:80", "http://a<b:80", "http://[::::]:80", "http://u:p[x@h:80",
    // ``new URL()`` reads a backslash as the start of the path.
    "http://h\\:80", "http://u\\:p@h:80",
  ])("rejects %j", (u) => expect(isValidProxyUrl(u)).toBe(false));
});

describe("maskProxyUrl", () => {
  it("hides credentials and host", () => {
    expect(maskProxyUrl("http://u:p@1.2.3.4:7890")).toBe("http://***:***@***:7890");
    expect(maskProxyUrl("socks5://h.example:1080")).toBe("socks5://***:1080");
  });
});

describe("proxy roster DO", () => {
  it("creates in order", async () => {
    expect(await post({ name: " A ", http: U1 })).toMatchObject({
      status: 201, body: { status: "created", name: "A", position: 1 },
    });
    await post({ name: "B", http: U2 });
    expect((await post({ name: "C", http: U1, position: 1 })).body.position).toBe(1);
    const r = await list();
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.body.proxies).toEqual([
      { name: "C", http: U1, https: U1, position: 1 },
      { name: "A", http: U1, https: U1, position: 2 },
      { name: "B", http: U2, https: U2, position: 3 },
    ]);
  });

  it("moves an existing proxy without touching its URL", async () => {
    for (const name of ["A", "B", "C"]) await post({ name, http: name === "C" ? U2 : U1 });
    expect(await post({ name: "C", position: 2 })).toMatchObject({
      status: 200, body: { status: "updated", position: 2 },
    });
    expect(await names()).toEqual(["A", "C", "B"]);
    expect((await list()).body.proxies[1].http).toBe(U2);
    expect((await post({ name: "A", position: 99 })).body.position).toBe(3);
    expect(await names()).toEqual(["C", "B", "A"]);
  });

  it.each([0, 1.5, "1", null])("rejects position %j", async (position) => {
    expect(await post({ name: "A", http: U1, position })).toMatchObject({
      status: 400, body: { error: "invalid_position" },
    });
  });

  it.each([
    [{ http: U1 }, "invalid_name"],
    [{ name: "  ", http: U1 }, "invalid_name"],
    [{ name: "a,b", http: U1 }, "invalid_name"],
    [{ name: "a\nb", http: U1 }, "invalid_name"],
    [{ name: "x".repeat(257), http: U1 }, "invalid_name"],
    [{ name: "A", http: "nope" }, "invalid_http"],
    [{ name: "A", http: "" }, "invalid_http"],
    [{ name: "A", http: U1, https: "nope" }, "invalid_https"],
  ])("rejects %j", async (body, error) => {
    expect(await post(body)).toMatchObject({ status: 400, body: { error } });
    expect((await list()).body.proxies).toEqual([]);
  });

  it("https follows http unless it was set separately", async () => {
    await post({ name: "A", http: U1, https: U1 });
    await post({ name: "A", http: U2 });
    expect((await list()).body.proxies[0]).toMatchObject({ http: U2, https: U2 });

    await post({ name: "A", https: U1 });
    await post({ name: "A", position: 1 });
    expect((await list()).body.proxies[0]).toMatchObject({ http: U2, https: U1 });

    await post({ name: "A", https: "" });
    expect((await list()).body.proxies[0]).toMatchObject({ http: U2, https: U2 });
  });

  it("requires http for a new name", async () => {
    expect(await post({ name: "new" })).toMatchObject({
      status: 400, body: { error: "http_required" },
    });
  });

  it("register access can only append", async () => {
    expect((await post({ name: "A", http: U1 }, "register")).status).toBe(201);
    expect(await post({ name: "A", http: U1 }, "register")).toMatchObject({
      status: 200, body: { status: "unchanged" },
    });
    expect(await post({ name: "A", http: U2 }, "register")).toMatchObject({
      status: 409, body: { error: "exists_with_different_urls" },
    });
    expect((await list()).body.proxies[0].http).toBe(U1);
    expect(await post({ name: "B", http: U2, position: 1 }, "register")).toMatchObject({
      status: 403, body: { error: "position_not_allowed" },
    });
    // Without a URL the answer would tell whether the name exists, and where.
    for (const name of ["A", "Z"]) {
      expect(await post({ name }, "register")).toMatchObject({
        status: 400, body: { error: "http_required" },
      });
    }
  });

  it("holds at most MAX_ROSTER_SIZE proxies", async () => {
    expect(MAX_ROSTER_SIZE).toBe(32);
    for (let i = 0; i < 32; i++) await post({ name: `P${i}`, http: U1 });
    expect(await post({ name: "one-more", http: U1 })).toMatchObject({
      status: 409, body: { error: "roster_full" },
    });
    expect((await post({ name: "P0", http: U2 })).status).toBe(200);
  });

  it("stores no plain text", async () => {
    await post({ name: "A", http: U1, https: U2 });
    await runInDurableObject(stub(), (_i, state) => {
      const raw = JSON.stringify([...state.storage.sql.exec("SELECT * FROM proxy_pool")]);
      for (const secret of ["hunter2", "10.1.1.1", "10.2.2.2"]) expect(raw).not.toContain(secret);
    });
  });

  it("masks URLs for the dashboard", async () => {
    await post({ name: "A", http: U1 });
    const r = await list("masked");
    expect(r.body.proxies[0]).toMatchObject({
      name: "A", http: "http://***:***@***:7890", https: "http://***:***@***:7890", position: 1,
    });
    expect(r.body.proxies[0].updated_ms).toBeGreaterThan(0);
    expect(JSON.stringify(r.body)).not.toMatch(/hunter2|10\.1\.1\.1/);
    expect(JSON.stringify((await call("GET", "access=nonsense")).body)).not.toContain("hunter2");
  });

  it("an unreadable entry is reported and can be repaired", async () => {
    await post({ name: "A", http: U1 });
    await post({ name: "B", http: U2 });
    await runInDurableObject(stub(), (_i, state) => {
      state.storage.sql.exec("UPDATE proxy_pool SET http_enc = 'AAAA' WHERE name = 'A'");
    });
    expect(await list()).toMatchObject({ status: 503, body: { error: "roster_undecryptable" } });
    const masked = (await list("masked")).body.proxies;
    expect(masked[0]).toMatchObject({ name: "A", http: null, https: null, error: "undecryptable" });
    expect(masked[1].http).toBe("http://***:***@***:7890");
    expect((await post({ name: "A", http: U1 }, "register")).status).toBe(409);
    expect(await post({ name: "A", position: 2 })).toMatchObject({
      status: 400, body: { error: "http_required" },
    });
    expect((await post({ name: "A", http: U2 })).status).toBe(200);
    expect((await list()).body.proxies[0]).toMatchObject({ name: "A", http: U2 });
  });

  it("answers 503 without the encryption key, but still lists names and deletes", async () => {
    await post({ name: "A", http: U1 });
    await runInDurableObject(stub(), async (_i, state) => {
      const roster = new ProxyRoster(state, { ...env, PROXY_POOL_ENCRYPTION_KEY: "" });
      const run = async (method: string, query: string, body?: unknown) => {
        const url = new URL(`https://do/do/proxy_pool?${query}`);
        const r = await roster.handle(
          new Request(url, { method, body: body ? JSON.stringify(body) : undefined }), url);
        return { status: r.status, body: (await r.json()) as any };
      };
      expect(await run("GET", "access=full")).toMatchObject({
        status: 503, body: { error: "roster_key_missing" },
      });
      expect((await run("POST", "access=full", { name: "B", http: U1 })).status).toBe(503);
      expect((await run("GET", "access=masked")).body.proxies[0]).toMatchObject({
        name: "A", error: "undecryptable",
      });
      expect(await run("DELETE", "access=full&name=A")).toMatchObject({
        status: 200, body: { deleted: true },
      });
    });
  });

  it("serialises concurrent posts", async () => {
    await Promise.all([post({ name: "A", http: U1 }), post({ name: "B", http: U2 })]);
    expect((await list()).body.proxies.map((p: any) => p.position)).toEqual([1, 2]);
    const same = await Promise.all([post({ name: "C", http: U1 }), post({ name: "C", http: U1 })]);
    expect(same.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(await names()).toHaveLength(3);
  });

  it("deletes, renumbers and keeps proxies_seen in step", async () => {
    await post({ name: "A & 1", http: U1 });
    await post({ name: "B", http: U2 });
    expect(await seenNames()).toEqual(["A & 1", "B"]);
    const q = `access=masked&name=${encodeURIComponent("A & 1")}`;
    expect(await call("DELETE", q)).toMatchObject({ status: 200, body: { deleted: true } });
    expect((await call("DELETE", q)).body.deleted).toBe(false);
    expect((await call("DELETE", "access=full")).status).toBe(400);
    expect((await list()).body.proxies).toMatchObject([{ name: "B", position: 1 }]);
    expect(await seenNames()).toEqual(["B"]);
  });
});
