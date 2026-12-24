import type { Env } from "./types";
import { decryptString, deriveAesKey, encryptString } from "./secret_box";

/**
 * Proxy roster (ADR-065) — the proxy pool runners load at startup.
 *
 * Lives in the RunnerRegistry DO. URLs hold credentials, so they are stored
 * encrypted and leave the Worker in clear text only for ``full`` access.
 * The caller's access level is decided in ``src/index.ts``.
 */

/** ``full`` = main token, ``masked`` = dashboard cookie, ``register`` = deployment script. */
export type RosterAccess = "full" | "masked" | "register";

/** ``/recommend_proxy`` considers at most 32 names. */
export const MAX_ROSTER_SIZE = 32;

const MAX_NAME_LEN = 256;
const MAX_URL_LEN = 2048;
const HKDF_SALT = "proxy-roster-v1";
const HKDF_INFO = "aes-gcm-key";

// Matched against the raw string: ``new URL()`` drops a default port, which
// would make "http://host:80" look like it has none. Brackets are excluded from
// the credentials because Python's URL parser rejects them, and backslashes
// because ``new URL()`` reads them as "/".
const PROXY_URL_RE =
  /^(https?|socks5):\/\/([^\s\x00-\x1f\x7f/\\?#@[\]]+@)?(\[[0-9a-fA-F:.]+\]|[^\s\x00-\x1f\x7f/\\?#@:[\]]+):(\d{1,5})\/?$/;

export function isValidProxyUrl(raw: string): boolean {
  if (raw.length > MAX_URL_LEN) return false;
  const port = Number(PROXY_URL_RE.exec(raw)?.[4] ?? 0);
  if (port < 1 || port > 65535) return false;
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}

export function maskProxyUrl(raw: string): string {
  const m = PROXY_URL_RE.exec(raw);
  return m ? `${m[1]}://${m[2] ? "***:***@" : ""}***:${m[4]}` : "***";
}

type RosterRow = {
  name: string;
  http_enc: string;
  https_enc: string | null;
  position: number;
  created_ms: number;
  updated_ms: number;
};

/** ``https`` is null when it follows ``http``. */
type ProxyUrls = { http: string; https: string | null };

export class ProxyRoster {
  private readonly state: DurableObjectState;
  private readonly env: Env;
  private readonly sql: SqlStorage;
  private cachedKey: CryptoKey | null = null;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS proxy_pool (
        name TEXT PRIMARY KEY,
        http_enc TEXT NOT NULL,
        https_enc TEXT,
        position INTEGER NOT NULL,
        created_ms INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL
      );
    `);
  }

  async handle(request: Request, url: URL): Promise<Response> {
    const access = parseAccess(url.searchParams.get("access"));
    switch (request.method) {
      case "GET":
        return access === "full" ? this.listFull() : this.listMasked();
      case "POST": {
        const body = (await request.json()) as Record<string, unknown>;
        return this.exclusive(() => this.upsert(body, access));
      }
      case "DELETE": {
        const name = url.searchParams.get("name") ?? "";
        return this.exclusive(async () => this.remove(name));
      }
      default:
        return respond({ error: "method not allowed" }, 405);
    }
  }

  /**
   * Run a write alone: awaiting ``crypto.subtle`` lets other requests in, so two
   * writes could otherwise read the same rows. Errors are caught inside because
   * one that escapes ``blockConcurrencyWhile`` resets the whole DO.
   */
  private exclusive(write: () => Promise<Response>): Promise<Response> {
    return this.state.blockConcurrencyWhile(async () => {
      try {
        return await write();
      } catch (err) {
        console.error("proxy roster write failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return respond({ error: "internal_error" }, 500);
      }
    });
  }

  private async listFull(): Promise<Response> {
    const key = await this.getKey();
    if (!key) return respond({ error: "roster_key_missing" }, 503);
    const proxies = [];
    for (const row of this.rows()) {
      const urls = await readUrls(key, row);
      // A partial pool would silently change which proxies a run uses.
      if (!urls) return respond({ error: "roster_undecryptable" }, 503);
      proxies.push({
        name: row.name,
        http: urls.http,
        https: urls.https ?? urls.http,
        position: row.position,
      });
    }
    return respond({ proxies, server_time: Date.now() });
  }

  private async listMasked(): Promise<Response> {
    const key = await this.getKey();
    const proxies = [];
    for (const row of this.rows()) {
      const urls = key && (await readUrls(key, row));
      proxies.push({
        name: row.name,
        http: urls ? maskProxyUrl(urls.http) : null,
        https: urls ? maskProxyUrl(urls.https ?? urls.http) : null,
        position: row.position,
        created_ms: row.created_ms,
        updated_ms: row.updated_ms,
        ...(urls ? {} : { error: "undecryptable" }),
      });
    }
    return respond({ proxies, server_time: Date.now() });
  }

  private async upsert(
    body: Record<string, unknown>,
    access: RosterAccess,
  ): Promise<Response> {
    const { http, https, position } = body;
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > MAX_NAME_LEN || /[,\x00-\x1f\x7f]/.test(name)) {
      return respond({ error: "invalid_name" }, 400);
    }
    if (access === "register" && position !== undefined) {
      return respond({ error: "position_not_allowed" }, 403);
    }
    if (position !== undefined && !(Number.isInteger(position) && (position as number) >= 1)) {
      return respond({ error: "invalid_position" }, 400);
    }
    // Otherwise the answer would tell whether the name exists, and where.
    if (access === "register" && http === undefined) {
      return respond({ error: "http_required" }, 400);
    }
    if (http !== undefined && !(typeof http === "string" && isValidProxyUrl(http))) {
      return respond({ error: "invalid_http" }, 400);
    }
    if (
      https !== undefined &&
      https !== "" &&
      !(typeof https === "string" && isValidProxyUrl(https))
    ) {
      return respond({ error: "invalid_https" }, 400);
    }
    const key = await this.getKey();
    if (!key) return respond({ error: "roster_key_missing" }, 503);

    const rows = this.rows();
    const existing = rows.find((r) => r.name === name);
    const current = existing ? await readUrls(key, existing) : null;
    if (access === "register" && existing && !current) {
      return respond({ error: "exists_with_different_urls" }, 409);
    }

    const newHttp = (http as string | undefined) ?? current?.http;
    if (newHttp === undefined) return respond({ error: "http_required" }, 400);
    let newHttps = https === undefined ? (current?.https ?? null) : (https as string);
    if (newHttps === "" || newHttps === newHttp) newHttps = null;

    const urlsChanged =
      !current || current.http !== newHttp || current.https !== newHttps;
    if (access === "register" && existing && urlsChanged) {
      return respond({ error: "exists_with_different_urls" }, 409);
    }
    if (!existing && rows.length >= MAX_ROSTER_SIZE) {
      return respond({ error: "roster_full" }, 409);
    }

    const order = rows.map((r) => r.name).filter((n) => n !== name);
    const slot =
      position !== undefined
        ? Math.min(position as number, order.length + 1)
        : (existing?.position ?? order.length + 1);
    order.splice(slot - 1, 0, name);
    if (existing && !urlsChanged && slot === existing.position) {
      return respond({ status: "unchanged", name, position: slot });
    }

    const httpEnc = await encryptString(key, newHttp);
    const httpsEnc = newHttps === null ? null : await encryptString(key, newHttps);
    const now = Date.now();
    this.state.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO proxy_pool (name, http_enc, https_enc, position, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           http_enc = excluded.http_enc,
           https_enc = excluded.https_enc,
           updated_ms = excluded.updated_ms`,
        name, httpEnc, httpsEnc, slot, now, now,
      );
      this.renumber(order);
      if (!existing) {
        // Show the new proxy in the per-proxy panel before any runner reports it.
        this.sql.exec(
          `INSERT INTO proxies_seen (id, name, first_seen_ms, last_seen_ms)
           VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
          name, name, now, now,
        );
      }
    });
    return existing
      ? respond({ status: "updated", name, position: slot })
      : respond({ status: "created", name, position: slot }, 201);
  }

  private remove(name: string): Response {
    if (!name) return respond({ error: "invalid_name" }, 400);
    const names = this.rows().map((r) => r.name);
    const deleted = names.includes(name);
    if (deleted) {
      this.state.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM proxy_pool WHERE name = ?", name);
        this.sql.exec("DELETE FROM proxies_seen WHERE id = ?", name);
        this.renumber(names.filter((n) => n !== name));
      });
    }
    return respond({ deleted, server_time: Date.now() });
  }

  private rows(): RosterRow[] {
    return this.sql
      .exec<RosterRow>("SELECT * FROM proxy_pool ORDER BY position, name")
      .toArray();
  }

  private renumber(order: string[]): void {
    order.forEach((name, i) => {
      this.sql.exec("UPDATE proxy_pool SET position = ? WHERE name = ?", i + 1, name);
    });
  }

  private async getKey(): Promise<CryptoKey | null> {
    const secret = this.env.PROXY_POOL_ENCRYPTION_KEY;
    if (!secret) return null;
    this.cachedKey ??= await deriveAesKey(secret, HKDF_SALT, HKDF_INFO);
    return this.cachedKey;
  }
}

/** Null when the entry was written with another key or is corrupt. */
async function readUrls(key: CryptoKey, row: RosterRow): Promise<ProxyUrls | null> {
  try {
    return {
      http: await decryptString(key, row.http_enc),
      https: row.https_enc === null ? null : await decryptString(key, row.https_enc),
    };
  } catch {
    return null;
  }
}

/** Anything unexpected gets the least access. */
function parseAccess(raw: string | null): RosterAccess {
  return raw === "full" || raw === "masked" ? raw : "register";
}

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}
