import {
  AlertEvent,
  AlertTestRequest,
  ALERT_SUMMARY_MAX_LEN,
  ConfigSnapshot,
  Env,
  LeaseRequest,
  LoginStateGetResponse,
  ReportRequest,
} from "./types";
import { renderDashboardHtml, commonDashboardStyles, escapeHtmlForServer } from "./dashboard_html";
import { recordAndDispatch } from "./alert_dispatcher";
import type { RosterAccess } from "./proxy_roster";
import {
  computeGlobalRecommendationBaseline,
  computeRecommendationPolicySummary,
  computeRecommendationRankScore,
  computeRecommendationShadow,
  parseRecommendationPolicyMode,
  type RecommendationPolicyInput,
  type RecommendationPolicySummaryInput,
  type RecommendationShadowFields,
} from "./recommend_policy";

export { ProxyCoordinator } from "./proxy_coordinator";
export { GlobalLoginState } from "./global_login_state";
export { MovieClaimState } from "./movie_claim_state";
export { RunnerRegistry } from "./runner_registry";
export { ConfigState } from "./config_state";
export { WorkDistributor } from "./work_distributor";
export { MetricsState } from "./metrics_state";

/**
 * W5.6 — Worker-level token-bucket rate limit.
 *
 * Best-effort defence against burst abuse from a single auth token within
 * one Worker isolate. Limits to `WORKER_RATE_LIMIT_PER_MIN` (default 1000)
 * requests per minute per token. Tokens refill linearly over the window;
 * a depleted bucket returns HTTP 429.
 *
 * Trade-offs:
 *
 * * Isolate-local: every Worker isolate runs an independent bucket. A
 *   single token spread across many isolates can still exceed the limit
 *   globally — but the Worker invocation model is sticky enough that a
 *   given runner usually pins to one isolate for the lifetime of its
 *   keep-alive HTTP connection.
 * * Cold-start reset: buckets do not persist. Acceptable for abuse
 *   protection (the operator can deploy a new wheel to reset) but not
 *   for SLO enforcement.
 *
 * Disable by setting `WORKER_RATE_LIMIT_PER_MIN=0` in `wrangler.toml`
 * `[vars]` (also the convention used by tests).
 */
const DEFAULT_RATE_LIMIT_PER_MIN = 1000;
const RATE_LIMIT_WINDOW_MS = 60_000;

interface BucketState {
  /** Tokens currently available in this bucket. */
  tokens: number;
  /** Wall-clock ms of the last token refill. */
  lastRefillMs: number;
}

/**
 * Module-scope (per-isolate) bucket store keyed by Bearer token. Workers do
 * not share JS state across isolates, so this is intentionally lightweight
 * — no eviction logic; the map grows by token count which is bounded by
 * the operator's deploy.
 */
const rateLimitBuckets = new Map<string, BucketState>();

/**
 * Decide whether *token* may make another request right now. Refills the
 * bucket linearly: a bucket sized at `capacity` per `RATE_LIMIT_WINDOW_MS`
 * gains `capacity / windowMs` tokens per millisecond elapsed since the
 * previous decision.
 */
function rateLimitAllow(token: string, capacity: number, nowMs: number): boolean {
  if (capacity <= 0) return true; // disabled
  let bucket = rateLimitBuckets.get(token);
  if (bucket === undefined) {
    bucket = { tokens: capacity, lastRefillMs: nowMs };
    rateLimitBuckets.set(token, bucket);
  } else {
    const elapsed = Math.max(0, nowMs - bucket.lastRefillMs);
    if (elapsed > 0) {
      const refill = (elapsed * capacity) / RATE_LIMIT_WINDOW_MS;
      bucket.tokens = Math.min(capacity, bucket.tokens + refill);
      bucket.lastRefillMs = nowMs;
    }
  }
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return true;
  }
  return false;
}

/** Test-only — reset the per-isolate bucket store. */
export function _resetRateLimitBucketsForTesting(): void {
  rateLimitBuckets.clear();
}

/** Test-only — expose the pure rate-limit decision with controllable nowMs. */
export function _rateLimitAllowForTesting(
  token: string,
  capacity: number,
  nowMs: number,
): boolean {
  return rateLimitAllow(token, capacity, nowMs);
}

/** Test-only — forcibly seed a bucket state (e.g. drained, just-refilled). */
export function _seedRateLimitBucketForTesting(
  token: string,
  tokens: number,
  lastRefillMs: number,
): void {
  rateLimitBuckets.set(token, { tokens, lastRefillMs });
}

function resolveRateLimitCapacity(env: Env): number {
  const raw = env.WORKER_RATE_LIMIT_PER_MIN;
  if (raw === undefined || raw === null || raw === "") {
    return DEFAULT_RATE_LIMIT_PER_MIN;
  }
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return DEFAULT_RATE_LIMIT_PER_MIN;
  return n > 0 ? n : 0;
}

/**
 * Endpoints that accept GET (every other request must be POST).  Kept as a
 * `Set` so adding new read-only routes is a one-line edit instead of touching
 * the conditional in two places.
 */
const GET_ALLOWED_PATHS = new Set<string>([
  "/state",
  "/login_state",
  "/login/history",
  "/movie_status",
  "/sweep_orphan_stages",
  "/active_runners",
  "/config",
  "/config/history",
  "/signals",
  "/signals/history",
  "/runners/history",
  "/dashboard",
  "/ops/snapshot",
  "/recommend_proxy",
  "/work/stats",
  "/metrics/range",
  "/proxies_seen",
  // ADR-065
  "/proxy_pool",
  // Phase-1 ADR-008
  "/sessions",
  "/alerts",
  // Phase-3 ADR-008
  "/movie_claim/stats",
]);

/** W5.3 — extra non-POST/non-GET methods allowed on specific routes. */
const PATCH_ALLOWED_PATHS = new Set<string>([
  "/config",
]);

/** Phase 2 / ADR-004 — DELETE-allowed routes for ops cleanup. */
const DELETE_ALLOWED_PATHS = new Set<string>([
  "/proxies_seen",
  // ADR-065
  "/proxy_pool",
]);

/**
 * Worker entry point.  Routes:
 *
 * Per-proxy throttling (ProxyCoordinator DO, addressed by `idFromName(proxy_id)`):
 * - `POST /lease`   — body `{ proxy_id, intended_sleep_ms }` → grant pacing slot.
 * - `POST /report`  — body `{ proxy_id, kind, ttl_ms?, reason? }` → record
 *                     CF/failure event OR mutate ban / cf_bypass state (P1-A).
 * - `GET  /state?proxy_id=...` — debug snapshot.
 *
 * Cross-runtime login state (GlobalLoginState DO, addressed by `idFromName("global")`):
 * - `GET  /login_state`                  — current logged-in proxy + decrypted cookie
 *   (Bearer only; a dashboard session gets `has_cookie` instead of `cookie`).
 * - `POST /login_state/acquire_lease`    — mutex for the next re-login attempt.
 * - `POST /login_state/publish`          — publish a fresh cookie (lease holder only).
 * - `POST /login_state/invalidate`       — mark current cookie bad (optimistic version lock).
 * - `POST /login_state/release_lease`    — owner releases the re-login mutex.
 * - `POST /login_state/report_all_blocked` — ADR-063: dedupe the all-blocked alert per episode.
 * - `POST /login_state/record_attempt`   — append a `{success|failure}` record
 *   (P2-C) to the rolling buffer used by the cooldown function.
 *
 * Cross-runner movie detail claim (MovieClaimState DO, addressed by
 * `idFromName("YYYY-MM-DD")` — per-day shard):
 * - `POST /claim_movie`    — body `{ href, holder_id, ttl_ms?, session_id?, date? }` → claim or check status.
 * - `POST /release_movie`  — body `{ href, holder_id, date? }` → relinquish a held claim.
 * - `POST /complete_movie` — body `{ href, holder_id, date? }` → mark claim done (legacy; commits immediately).
 * - `POST /stage_complete_movie`    — body `{ href, holder_id, session_id, date? }`
 *                                     → Phase-1 staged completion awaiting commit / rollback.
 * - `POST /commit_completed_movies` — body `{ session_id, date? }`
 *                                     → promote every staged entry for *session_id* to committed.
 * - `POST /rollback_staged_movies`  — body `{ session_id, date? }`
 *                                     → drop every staged entry for *session_id* (no peer impact).
 * - `GET  /sweep_orphan_stages?older_than_ms=<ms>&date=YYYY-MM-DD`
 *                                     → cron-only safety-net prune of long-orphaned stages.
 * - `POST /report_failure` — body `{ href, holder_id?, error_kind?, cooldown_ms?, date? }`
 *                            → record a failure + bump cooldown (P2-A).
 * - `GET  /movie_status?href=...&date=YYYY-MM-DD` — ops debug.
 *
 * Runner registry (RunnerRegistry DO, singleton `idFromName("runners")`, P2-E):
 * - `POST /register`       — body `{ holder_id, workflow_run_id?, workflow_name?, started_at?, proxy_pool_hash?, page_range? }`.
 * - `POST /heartbeat`      — body `{ holder_id }` → refresh `last_heartbeat`.
 * - `POST /unregister`     — body `{ holder_id }` → atexit-style removal.
 * - `GET  /active_runners` — read-only snapshot for ops dashboards.
 *
 * Proxy roster (RunnerRegistry DO, ADR-065):
 * - `GET    /proxy_pool`        — the pool; full URLs for the main token, masked for the dashboard cookie.
 * - `POST   /proxy_pool`        — body `{ name, http?, https?, position? }` → add or update one proxy.
 * - `DELETE /proxy_pool?name=X` — remove one proxy.
 *
 * Liveness:
 * - `GET  /health`  — unauthenticated 200 OK probe.
 *
 * Auth: every endpoint except `/health` requires header
 * `Authorization: Bearer <PROXY_COORDINATOR_TOKEN>` (set via
 * `wrangler secret put PROXY_COORDINATOR_TOKEN`).  The same token also
 * derives the AES-GCM key used by GlobalLoginState to encrypt cookies at
 * rest, so rotating it forces the next runner to re-login (see
 * `src/global_login_state.ts`).  One exception: `POST /proxy_pool` also accepts
 * `PROXY_REGISTER_TOKEN`, which can add a proxy and nothing else (ADR-065).
 */
export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }

    // ── W5.1 dashboard public surface ────────────────────────────────────
    // The login form + login POST are intentionally pre-auth: they ARE
    // the dashboard auth gate. `/` and `/dashboard` render either the
    // login form (no valid cookie) or the dashboard (valid cookie).
    if (DASHBOARD_PUBLIC_PATHS.has(url.pathname)) {
      return await handleDashboardPublic(request, env, url);
    }
    if (url.pathname === "/dashboard/logout") {
      return handleDashboardLogout();
    }

    // ── Standard auth (Bearer header OR dashboard cookie) ────────────────
    const cookieAuth =
      COOKIE_AUTH_PATHS.has(url.pathname) &&
      (await verifyDashboardCookie(
        env,
        readCookie(request, DASHBOARD_COOKIE_NAME),
      ));
    const tokenAuth = checkAuth(request, env);
    const registerAuth = checkRegisterAuth(request, env, url);
    if (!cookieAuth && !tokenAuth && !registerAuth) {
      return jsonResponse({ error: "unauthorized" }, 401);
    }

    // W5.6 — token-bucket rate limit. Runs AFTER auth so unauthenticated
    // probes can't poison legitimate tokens' buckets, and BEFORE the
    // route switch so a depleted bucket short-circuits cheap routes.
    //
    // Bucket key: the Bearer token if valid (machine-to-machine
    // workflow), or the literal "dashboard" sentinel for cookie-authed
    // requests — operator polling at 30 s is well under any sane limit
    // but we still want it metered so a runaway dashboard tab is
    // visible in metrics.
    const bucketKey = tokenAuth || registerAuth ? extractBearerToken(request) : "dashboard";
    const capacity = resolveRateLimitCapacity(env);
    if (bucketKey && !rateLimitAllow(bucketKey, capacity, Date.now())) {
      return jsonResponse({ error: "rate_limited" }, 429);
    }

    if (
      request.method !== "POST" &&
      !GET_ALLOWED_PATHS.has(url.pathname) &&
      !(request.method === "PATCH" && PATCH_ALLOWED_PATHS.has(url.pathname)) &&
      !(request.method === "DELETE" && DELETE_ALLOWED_PATHS.has(url.pathname))
    ) {
      return jsonResponse({ error: "method not allowed" }, 405);
    }

    try {
      switch (url.pathname) {
        case "/lease": {
          const body = (await request.json()) as LeaseRequest;
          const proxyId = normalizeProxyId(body?.proxy_id);
          if (!proxyId) return jsonResponse({ error: "missing proxy_id" }, 400);
          return await forwardToProxyDo(env, proxyId, "/do/lease", body);
        }
        case "/report": {
          const body = (await request.json()) as ReportRequest;
          const proxyId = normalizeProxyId(body?.proxy_id);
          if (!proxyId) return jsonResponse({ error: "missing proxy_id" }, 400);
          return await forwardToProxyDo(env, proxyId, "/do/report", body);
        }
        case "/state": {
          const proxyId = normalizeProxyId(url.searchParams.get("proxy_id"));
          if (!proxyId) return jsonResponse({ error: "missing proxy_id" }, 400);
          return await forwardToProxyDo(env, proxyId, "/do/state", null);
        }
        case "/login_state": {
          const resp = await forwardToGlobalLoginStateDo(env, "/do/login_state/get", "GET", null);
          if (checkAuth(request, env)) return resp;
          // Dashboard session: the plaintext JavDB cookie must not reach the browser.
          const { cookie, ...rest } = (await resp.json()) as LoginStateGetResponse;
          return jsonResponse({ ...rest, has_cookie: Boolean(cookie) }, resp.status);
        }
        case "/login_state/acquire_lease": {
          const body = await request.json();
          return await forwardToGlobalLoginStateDo(
            env, "/do/login_state/acquire_lease", "POST", body,
          );
        }
        case "/login_state/publish": {
          const body = await request.json();
          return await forwardToGlobalLoginStateDo(
            env, "/do/login_state/publish", "POST", body,
          );
        }
        case "/login_state/invalidate": {
          const body = await request.json();
          return await forwardToGlobalLoginStateDo(
            env, "/do/login_state/invalidate", "POST", body,
          );
        }
        case "/login_state/release_lease": {
          const body = await request.json();
          return await forwardToGlobalLoginStateDo(
            env, "/do/login_state/release_lease", "POST", body,
          );
        }
        case "/login_state/record_attempt": {
          // P2-C — append a {success|failure} record into the
          // GlobalLoginState DO's rolling `recent_attempts` buffer.
          // The DO returns the post-append cooldown so the caller can
          // ack the next acquire_lease decision without an extra
          // round-trip — this matters for the cookie publisher path
          // which reports its own outcome immediately after publish().
          const body = await request.json();
          return await forwardToGlobalLoginStateDo(
            env, "/do/login_state/record_attempt", "POST", body,
          );
        }
        case "/login_state/report_all_blocked": {
          // ADR-063 — spider reports that every login proxy is blocked;
          // the DO answers `first: true` once per blocked episode.
          const body = await request.json();
          return await forwardToGlobalLoginStateDo(
            env, "/do/login_state/report_all_blocked", "POST", body,
          );
        }
        // ── P1-B: per-day movie claim shard (W2.2: sub-sharded by href) ─
        case "/claim_movie": {
          const body = (await request.json()) as { href?: string; date?: string };
          const shard = resolveClaimShardForHref(env, body?.date, String(body?.href ?? ""));
          return await forwardToMovieClaimDo(env, shard, "/do/claim_movie", "POST", body);
        }
        case "/release_movie": {
          const body = (await request.json()) as { href?: string; date?: string };
          const shard = resolveClaimShardForHref(env, body?.date, String(body?.href ?? ""));
          return await forwardToMovieClaimDo(env, shard, "/do/release_movie", "POST", body);
        }
        case "/complete_movie": {
          const body = (await request.json()) as { href?: string; date?: string };
          const shard = resolveClaimShardForHref(env, body?.date, String(body?.href ?? ""));
          return await forwardToMovieClaimDo(env, shard, "/do/complete_movie", "POST", body);
        }
        case "/stage_complete_movie": {
          const body = (await request.json()) as { href?: string; date?: string };
          const shard = resolveClaimShardForHref(env, body?.date, String(body?.href ?? ""));
          return await forwardToMovieClaimDo(
            env, shard, "/do/stage_complete_movie", "POST", body,
          );
        }
        case "/commit_completed_movies": {
          const body = (await request.json()) as { date?: string };
          return await fanOutToAllClaimShards(
            env, body?.date, "/do/commit_completed_movies", "POST", body,
          );
        }
        case "/rollback_staged_movies": {
          const body = (await request.json()) as { date?: string };
          return await fanOutToAllClaimShards(
            env, body?.date, "/do/rollback_staged_movies", "POST", body,
          );
        }
        case "/sweep_orphan_stages": {
          const date = url.searchParams.get("date");
          const upstreamPath = `/do/sweep_orphan_stages?${url.searchParams.toString()}`;
          return await fanOutToAllClaimShards(env, date, upstreamPath, "GET", null);
        }
        case "/report_failure": {
          const body = (await request.json()) as { href?: string; date?: string };
          const shard = resolveClaimShardForHref(env, body?.date, String(body?.href ?? ""));
          return await forwardToMovieClaimDo(env, shard, "/do/report_failure", "POST", body);
        }
        case "/movie_status": {
          const date = url.searchParams.get("date");
          const href = url.searchParams.get("href") ?? "";
          const shard = resolveClaimShardForHref(env, date, href);
          const upstreamUrl = `/do/movie_status?${url.searchParams.toString()}`;
          return await forwardToMovieClaimDo(env, shard, upstreamUrl, "GET", null);
        }
        // Phase-3 ADR-008 — aggregate today's MovieClaim stats by fanning
        // out to every sub-shard. `fanOutToAllClaimShards` sums numeric
        // fields and dedups non-numeric ones, which matches the count
        // shape returned by `/do/movie_claim/stats`.
        case "/movie_claim/stats": {
          const date = url.searchParams.get("date");
          return await fanOutToAllClaimShards(
            env, date, "/do/movie_claim/stats", "GET", null,
          );
        }
        // ── P2-E: runner registry singleton ───────────────────────────
        case "/register": {
          const body = await request.json();
          const resp = await forwardToRunnerRegistryDo(
            env, "/do/register", "POST", body,
          );
          return await embedConfigSnapshot(env, resp);
        }
        case "/heartbeat": {
          const body = await request.json();
          const resp = await forwardToRunnerRegistryDo(
            env, "/do/heartbeat", "POST", body,
          );
          return await embedConfigSnapshot(env, resp);
        }
        case "/unregister": {
          const body = await request.json();
          return await forwardToRunnerRegistryDo(env, "/do/unregister", "POST", body);
        }
        case "/active_runners":
          return await forwardToRunnerRegistryDo(env, "/do/active_runners", "GET", null);
        // Phase-1 ADR-008 — runner-reported session lifecycle
        case "/sessions":
          return await forwardToRunnerRegistryDo(
            env,
            "/do/sessions?" + url.searchParams.toString(),
            "GET",
            null,
          );
        // Phase-1 ADR-008 — alert history + ack + test trigger
        case "/alerts":
          return await forwardToRunnerRegistryDo(
            env,
            "/do/alerts?" + url.searchParams.toString(),
            "GET",
            null,
          );
        case "/alerts/ack": {
          const body = await request.json();
          return await forwardToRunnerRegistryDo(env, "/do/alerts/ack", "POST", body);
        }
        case "/alerts/test": {
          const body = (await request.json().catch(() => ({}))) as AlertTestRequest;
          const now = Date.now();
          const summary = (
            typeof body?.summary === "string" && body.summary.trim()
              ? body.summary.trim()
              : "Manual alert test (dashboard probe)"
          ).slice(0, ALERT_SUMMARY_MAX_LEN);
          const alert: AlertEvent = {
            id: `test-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
            kind: "manual_test",
            ts: now,
            severity: "warning",
            summary,
            details: { triggered_by: "dashboard" },
          };
          await recordAndDispatch(env, alert);
          return jsonResponse({ recorded: true, alert });
        }
        // Phase-1 ADR-008 — mutation buttons (no-Python-consumer-needed)
        case "/proxies/ban": {
          const body = (await request.json()) as {
            proxy_id?: string;
            ttl_ms?: number;
            reason?: string;
          };
          const proxyId = normalizeProxyId(body?.proxy_id);
          if (!proxyId) return jsonResponse({ error: "missing proxy_id" }, 400);
          const reportBody: ReportRequest = {
            proxy_id: proxyId,
            kind: "ban",
            ttl_ms: body?.ttl_ms,
            reason: body?.reason ?? "dashboard manual ban",
          };
          return await forwardToProxyDo(env, proxyId, "/do/report", reportBody);
        }
        case "/proxies/unban": {
          const body = (await request.json()) as {
            proxy_id?: string;
            reason?: string;
          };
          const proxyId = normalizeProxyId(body?.proxy_id);
          if (!proxyId) return jsonResponse({ error: "missing proxy_id" }, 400);
          const reportBody: ReportRequest = {
            proxy_id: proxyId,
            kind: "unban",
            reason: body?.reason ?? "dashboard manual unban",
          };
          return await forwardToProxyDo(env, proxyId, "/do/report", reportBody);
        }
        case "/login/invalidate_force": {
          // Force invalidate without optimistic version lock: pass version=0
          // so the DO matches when its own version is 0 (fresh state). For
          // any other version, we read the current and pass it. Use a
          // two-step to avoid an extra route: GET current version then POST.
          const cur = await forwardToGlobalLoginStateDo(
            env, "/do/login_state/get", "GET", null,
          );
          let version = 0;
          try {
            const curData = (await cur.json()) as { version?: number };
            version = Number(curData?.version ?? 0);
          } catch {
            version = 0;
          }
          return await forwardToGlobalLoginStateDo(
            env,
            "/do/login_state/invalidate",
            "POST",
            { version },
          );
        }
        // W5.1 — runtime observability snapshot consumed by /dashboard
        // SPA (cookie-authed) AND by external monitoring scripts
        // (Bearer-authed). /dashboard + / are served pre-switch by
        // handleDashboardPublic so they can also render the login form.
        case "/ops/snapshot": {
          const snapResp = await aggregateOpsSnapshot(env, url);
          // Phase 2 / ADR-003 — also persist for time-series. Source
          // tag distinguishes from cron-driven writes. Fire-and-forget
          // via waitUntil so the response is not blocked.
          if (env.METRICS_STATE_DO) {
            const cloned = snapResp.clone();
            _ctx.waitUntil((async () => {
              try {
                const payload = await cloned.json();
                // Use forwardToMetricsStateDo (which buffers the response body
                // via .text()) rather than stub.fetch() directly. The
                // body-buffering step prevents the SQLite WAL isolated-storage
                // error in vitest-pool-workers and mirrors the same pattern used
                // by the cron scheduled handler (Task 9 / ADR-003).
                await forwardToMetricsStateDo(
                  env,
                  "/do/metrics/record",
                  "POST",
                  { ts: Date.now(), payload, source: "dashboard" },
                );
              } catch (err) {
                console.warn("dashboard metrics write failed", {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            })());
          }
          return snapResp;
        }
        // W5.5 — cross-DO health aggregation; returns proxy IDs ranked
        // by their most-recent ProxyCoordinator health snapshot.
        case "/recommend_proxy":
          return await recommendProxies(env, url);
        // W5.2 — WorkDistributor singleton (deduplicated work queue with
        // visibility leases). All four mutating routes are POSTs; /work/stats
        // is the read-only ops endpoint.
        case "/work/enqueue": {
          const body = await request.json();
          return await forwardToWorkDistributorDo(env, "/do/work/enqueue", "POST", body);
        }
        case "/work/pull": {
          const body = await request.json();
          return await forwardToWorkDistributorDo(env, "/do/work/pull", "POST", body);
        }
        case "/work/complete": {
          const body = await request.json();
          return await forwardToWorkDistributorDo(env, "/do/work/complete", "POST", body);
        }
        case "/work/release": {
          const body = await request.json();
          return await forwardToWorkDistributorDo(env, "/do/work/release", "POST", body);
        }
        case "/work/stats":
          return await forwardToWorkDistributorDo(env, "/do/work/stats", "GET", null);
        // W5.4 — operator-pushed active signals (live in RunnerRegistry DO)
        case "/signal": {
          const body = await request.json();
          return await forwardToRunnerRegistryDo(env, "/do/signal", "POST", body);
        }
        case "/signals":
          return await forwardToRunnerRegistryDo(env, "/do/signals", "GET", null);
        // Phase 2 / ADR-002 — event log history endpoints
        case "/signals/history":
          return await forwardToRunnerRegistryDo(
            env,
            "/do/signals/history?" + url.searchParams.toString(),
            "GET",
            null,
          );
        case "/runners/history":
          return await forwardToRunnerRegistryDo(
            env,
            "/do/runners/history?" + url.searchParams.toString(),
            "GET",
            null,
          );
        // Phase 2 / ADR-004 — proxies_seen: enumerable proxy roster
        case "/proxies_seen":
          return await forwardToRunnerRegistryDo(
            env,
            "/do/proxies_seen?" + url.searchParams.toString(),
            request.method as "GET" | "DELETE",
            null,
          );
        // ADR-065 — proxy roster. Only the access level decided here and the
        // name reach the DO; client query parameters are never forwarded.
        case "/proxy_pool": {
          const method = request.method;
          if (method !== "GET" && method !== "POST" && method !== "DELETE") {
            return jsonResponse({ error: "method not allowed" }, 405);
          }
          const access: RosterAccess = tokenAuth ? "full" : cookieAuth ? "masked" : "register";
          const query = new URLSearchParams({ access });
          let body: unknown = null;
          if (method === "POST") {
            // Parsed here because the generic handler below logs the parser's
            // message, which quotes the input and could contain a password.
            try {
              body = await request.json();
            } catch {
              /* rejected below */
            }
            if (typeof body !== "object" || body === null || Array.isArray(body)) {
              return jsonResponse({ error: "invalid_json" }, 400);
            }
          } else if (method === "DELETE") {
            query.set("name", url.searchParams.get("name") ?? "");
          }
          return await forwardToRunnerRegistryDo(env, `/do/proxy_pool?${query}`, method, body);
        }
        // W5.3 — dynamic config singleton (ConfigState DO)
        case "/config": {
          if (request.method === "PATCH") {
            const body = await request.json();
            // Phase 2 / ADR-002 — pass actor headers so the DO can write the
            // audit row with the correct actor identity and actor_kind.
            return await forwardToConfigStateDo(env, "/do/patch", "POST", body, request);
          }
          return await forwardToConfigStateDo(env, "/do/config", "GET", null);
        }
        // Phase 2 / ADR-002 — config audit log history (DO-internal endpoint
        // exposed at the Worker level; full Task 11 may extend further).
        case "/config/history":
          return await forwardToConfigStateDo(
            env,
            "/do/config/history?" + historyQuery(request, env, url),
            "GET",
            null,
          );
        // Phase 2 / ADR-002 — login event log history (GlobalLoginState DO)
        case "/login/history":
          return await forwardToGlobalLoginStateDo(
            env,
            "/do/login/history?" + url.searchParams.toString(),
            "GET",
            null,
          );
        // W5.7 / ADR-003 — MetricsState DO
        case "/metrics/record": {
          const body = await request.json();
          return await forwardToMetricsStateDo(env, "/do/metrics/record", "POST", body);
        }
        case "/metrics/range":
          return await forwardToMetricsStateDo(
            env, `/do/metrics/range?${historyQuery(request, env, url)}`, "GET", null,
          );
        case "/metrics/prune": {
          const body = await request.json();
          return await forwardToMetricsStateDo(env, "/do/metrics/prune", "POST", body);
        }
        default:
          return jsonResponse({ error: "not found" }, 404);
      }
    } catch (err) {
      // Do NOT echo the raw error message to the caller: DO handlers can
      // throw with SQL fragments, file paths, or partial cookies in the
      // exception text. Log to Workers logs (operator-only) and respond
      // with a stable opaque ``internal_error`` so external observers
      // can't probe internal state via crafted bad requests.
      const message = err instanceof Error ? err.message : String(err);
      console.error("worker fetch handler error", {
        path: url.pathname,
        method: request.method,
        error: message,
      });
      return jsonResponse({ error: "internal_error" }, 500);
    }
  },

  /**
   * Phase 2 / ADR-003 — Cron 1-min tick.
   *
   * Pulls the current /ops/snapshot payload and writes it to
   * MetricsState DO. The DO applies idle suppression internally
   * (skips writes when the system is fully idle except at
   * active↔idle boundaries and top-of-hour heartbeats).
   *
   * Errors are logged and swallowed — a cron failure must never
   * surface to the operator. The next tick (1 min later) re-tries.
   */
  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    if (!env.METRICS_STATE_DO) return;
    try {
      const fakeUrl = new URL("https://internal/ops/snapshot");
      const snapResp = await aggregateOpsSnapshot(env, fakeUrl);
      const payload = await snapResp.json();
      // Use forwardToMetricsStateDo (which buffers the response body via .text())
      // rather than stub.fetch() directly. The body-buffering step prevents the
      // SQLite WAL isolated-storage error in vitest-pool-workers and mirrors the
      // same pattern used by all other forwardTo* helpers.
      await forwardToMetricsStateDo(
        env,
        "/do/metrics/record",
        "POST",
        { ts: Date.now(), payload, source: "cron" },
      );
    } catch (err) {
      console.error("scheduled handler error", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
};

function checkAuth(request: Request, env: Env): boolean {
  const token = env.PROXY_COORDINATOR_TOKEN;
  if (!token) {
    /**
     * Fail closed if no token is configured.  This avoids accidentally
     * exposing the coordinator to the public internet during a misconfigured
     * deploy.  Operators must `wrangler secret put PROXY_COORDINATOR_TOKEN`
     * before the Worker becomes usable.
     */
    return false;
  }
  const provided = extractBearerToken(request);
  if (!provided) return false;
  return constantTimeEqual(provided, token);
}

/**
 * Query string for the history DOs that retain old config values. Callers
 * without a valid Bearer token (dashboard cookie only) get `redact=1`, which
 * overrides any `redact` they sent themselves.
 */
function historyQuery(request: Request, env: Env, url: URL): string {
  const query = new URLSearchParams(url.searchParams);
  query.set("redact", checkAuth(request, env) ? "0" : "1");
  return query.toString();
}

/**
 * ADR-065 — the token kept on proxy hosts by deployment scripts. It opens
 * ``POST /proxy_pool`` only, so a compromised proxy cannot read the roster.
 */
function checkRegisterAuth(request: Request, env: Env, url: URL): boolean {
  if (request.method !== "POST" || url.pathname !== "/proxy_pool") return false;
  const token = env.PROXY_REGISTER_TOKEN;
  const provided = extractBearerToken(request);
  return Boolean(token && provided) && constantTimeEqual(provided, token!);
}

/**
 * Return the raw Bearer token from the request, or the empty string if
 * the header is absent / malformed. Used by W5.6 rate limiting to key
 * buckets by token without coupling to `checkAuth`'s validation logic.
 */
function extractBearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  if (!header.toLowerCase().startsWith("bearer ")) return "";
  return header.slice("bearer ".length).trim();
}

/**
 * W5.1 — paths where the dashboard cookie alone (no Bearer header)
 * satisfies authentication. The cookie is HMAC-signed against
 * ``PROXY_COORDINATOR_TOKEN`` and only issued after a successful
 * password login at ``POST /dashboard/login`` (`DASHBOARD_PASSWORD`
 * secret). External monitoring scripts hitting these same paths can
 * still use the standard ``Authorization: Bearer`` header.
 */
const COOKIE_AUTH_PATHS = new Set<string>([
  "/",
  "/dashboard",
  "/ops/snapshot",
  "/recommend_proxy",
  "/signals/history",
  "/runners/history",
  "/login/history",
  "/config/history",
  "/metrics/range",
  "/dashboard/logout",
  // Phase-1 ADR-008 — dashboard reads + mutation buttons go via cookie.
  "/sessions",
  "/alerts",
  "/alerts/ack",
  "/alerts/test",
  "/proxies/ban",
  "/proxies/unban",
  "/login/invalidate_force",
  // Phase-3 ADR-008 — Login state panel polls this directly on every
  // dashboard refresh to surface non-sensitive fields + Force re-login.
  // Without the cookie path the panel would 401 on every poll.
  "/login_state",
  // Existing — needed for the "Pause Pipeline" toggle which PATCHes config.
  "/config",
  "/signal",
  // Phase-3 ADR-008 — dashboard reads these via cookie auth.
  "/movie_claim/stats",
  "/work/stats",
  // ADR-065 — a cookie sees masked URLs only.
  "/proxy_pool",
]);

/** Routes inside ``/dashboard/*`` that bypass the normal auth gate
 *  because they ARE the auth gate. ``/dashboard/login`` accepts a
 *  password POST; ``/`` and ``/dashboard`` either render the login
 *  form (no cookie) or the dashboard (valid cookie) inline. */
const DASHBOARD_PUBLIC_PATHS = new Set<string>([
  "/",
  "/dashboard",
  "/dashboard/login",
]);

const DASHBOARD_COOKIE_NAME = "dashboard_session";
const DASHBOARD_DEFAULT_SESSION_TTL_SEC = 8 * 60 * 60; // 8 h

/**
 * HMAC-SHA256 sign a payload with the Worker's main token as the key.
 * Returns the signature as a lowercase hex string.
 */
async function hmacSign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  );
  return arrayBufferToHex(sig);
}

function arrayBufferToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Build a dashboard session cookie value of the form
 * ``<expiry_ms>.<hex_signature>``. The signature commits to a
 * versioned label + the expiry so neither field can be modified
 * without invalidating the cookie.
 */
async function buildDashboardCookie(env: Env, ttlSec: number): Promise<string> {
  const exp = Date.now() + ttlSec * 1000;
  const sig = await hmacSign(
    env.PROXY_COORDINATOR_TOKEN,
    `dashboard_session_v1:${exp}`,
  );
  return `${exp}.${sig}`;
}

/**
 * Verify a dashboard session cookie. Returns true iff:
 *   - it parses as ``<int>.<hex>``;
 *   - the expiry is in the future;
 *   - the signature matches when recomputed with the current token.
 *
 * Constant-time equality protects against timing-side-channel attacks
 * on the signature half. Returns false on every failure mode so the
 * caller doesn't need to differentiate between "no cookie" and "bad
 * cookie".
 */
async function verifyDashboardCookie(
  env: Env,
  rawCookie: string,
): Promise<boolean> {
  if (!rawCookie) return false;
  const dot = rawCookie.indexOf(".");
  if (dot <= 0) return false;
  const expStr = rawCookie.slice(0, dot);
  const providedSig = rawCookie.slice(dot + 1);
  const exp = parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  let expectedSig: string;
  try {
    expectedSig = await hmacSign(
      env.PROXY_COORDINATOR_TOKEN,
      `dashboard_session_v1:${exp}`,
    );
  } catch {
    return false;
  }
  return constantTimeEqual(providedSig, expectedSig);
}

/** Read one cookie value from the request's ``Cookie:`` header.
 *  Returns the empty string when the header is missing or the named
 *  cookie isn't present. Defensive parse — does not pull in a full
 *  cookie library. */
function readCookie(request: Request, name: string): string {
  const header = request.headers.get("cookie") ?? "";
  if (!header) return "";
  const parts = header.split(";");
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    if (k !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return "";
}

function resolveDashboardSessionTtlSec(env: Env): number {
  const raw = env.DASHBOARD_SESSION_TTL_SEC;
  if (!raw) return DASHBOARD_DEFAULT_SESSION_TTL_SEC;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 60) return DASHBOARD_DEFAULT_SESSION_TTL_SEC;
  // Hard ceiling at 30 days so an accidentally-large value can't keep a
  // stale session alive forever.
  return Math.min(n, 30 * 24 * 60 * 60);
}

function constantTimeEqual(a: string, b: string): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function normalizeProxyId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) return "";
  return trimmed;
}

async function forwardToProxyDo(
  env: Env,
  proxyId: string,
  path: string,
  body: unknown,
): Promise<Response> {
  const id = env.PROXY_DO.idFromName(proxyId);
  const stub = env.PROXY_DO.get(id);
  const init: RequestInit =
    body === null
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        };
  return stub.fetch(`https://do${path}`, init);
}

/**
 * Forward to the singleton GlobalLoginState DO.  The fixed `idFromName("global")`
 * means every Worker instance / GH Actions runner converges on the same DO,
 * which is essential — a per-runner DO id would silently fragment the login
 * state and re-introduce the very problem this DO exists to solve.
 *
 * The DO response body is materialised here (``await response.text()``)
 * before being re-emitted as a fresh Response.  Streaming the original body
 * across the JSRPC boundary would leak the DO's SQLite read transaction
 * past the Worker fetch handler's await point, which `vitest-pool-workers`
 * detects as "Failed to pop isolated storage stack frame" — see
 * https://developers.cloudflare.com/workers/runtime-apis/rpc/lifecycle.
 * In production the body is small (≤ 200 bytes JSON) so the buffering cost
 * is negligible.
 */
async function forwardToGlobalLoginStateDo(
  env: Env,
  path: string,
  method: "GET" | "POST",
  body: unknown,
): Promise<Response> {
  const id = env.GLOBAL_LOGIN_STATE_DO.idFromName("global");
  const stub = env.GLOBAL_LOGIN_STATE_DO.get(id);
  const init: RequestInit =
    method === "GET"
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
        };
  const upstream = await stub.fetch(`https://do${path}`, init);
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

/**
 * Forward to a per-day-sharded {@link MovieClaimState} DO (P1-B).  The shard
 * key is a `YYYY-MM-DD` string in the operational time zone (Asia/Singapore,
 * mirroring `path_helper.ensure_dated_dir` on the Python side); a single
 * day's claims live in one DO instance and old shards naturally evict via
 * the Cloudflare DO LRU.
 *
 * The DO response body is buffered through ``await text()`` before being
 * re-emitted, mirroring `forwardToGlobalLoginStateDo` — see that function's
 * comment for why streaming would break vitest-pool-workers' isolated
 * storage stack-frame cleanup.
 *
 * Returns a 503 when the binding is missing (i.e. the v3 migration has not
 * been applied yet) so the Python client treats it as ``Unavailable`` and
 * falls open to local-only behaviour.
 */
async function forwardToMovieClaimDo(
  env: Env,
  shardId: string,
  path: string,
  method: "GET" | "POST",
  body: unknown,
): Promise<Response> {
  if (!env.MOVIE_CLAIM_DO) {
    return jsonResponse(
      { error: "movie_claim_state binding not configured (apply v3 migration)" },
      503,
    );
  }
  const id = env.MOVIE_CLAIM_DO.idFromName(shardId);
  const stub = env.MOVIE_CLAIM_DO.get(id);
  const init: RequestInit =
    method === "GET"
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
        };
  const upstream = await stub.fetch(`https://do${path}`, init);
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

/**
 * Compute the per-day shard ID for a `MovieClaimState` request.  Accepts an
 * explicit `YYYY-MM-DD` from the caller (mandatory when crossing day
 * boundaries within a long-running ingestion — the caller passes the *task
 * dispatch time* date so the same movie always maps to the same shard) and
 * falls back to the Worker's current time in Asia/Singapore.
 *
 * Returns the bare date string; the Asia/Singapore tz is implicit and stays
 * out of the shard ID to keep DO names compact (Cloudflare caps `idFromName`
 * at 256 chars but recommends much shorter for log readability).
 */
/**
 * Forward to the singleton {@link RunnerRegistry} DO (P2-E).  The fixed
 * `idFromName("runners")` collapses every Worker / runner to one DO so a
 * register/heartbeat from any runtime joins the same registry.
 *
 * Body buffering mirrors `forwardToGlobalLoginStateDo` / `forwardToMovieClaimDo`
 * for the same vitest-pool-workers reason — see those functions' comments.
 *
 * Returns 503 when the binding is missing (i.e. v3 migration not yet
 * deployed to register the `RunnerRegistry` class).  The Python client
 * treats 503 as ``Unavailable`` and falls open to "no registry, no
 * heartbeat", so a stale Worker deploy is graceful rather than fatal.
 */
async function forwardToRunnerRegistryDo(
  env: Env,
  path: string,
  method: "GET" | "POST" | "DELETE",
  body: unknown,
): Promise<Response> {
  if (!env.RUNNER_REGISTRY_DO) {
    return jsonResponse(
      { error: "runner_registry binding not configured (apply v3 migration)" },
      503,
    );
  }
  const id = env.RUNNER_REGISTRY_DO.idFromName("runners");
  const stub = env.RUNNER_REGISTRY_DO.get(id);
  const init: RequestInit =
    method === "GET" || method === "DELETE"
      ? { method }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
        };
  const upstream = await stub.fetch(`https://do${path}`, init);
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

/**
 * W5.3 — proxy a request to the singleton ConfigState DO.
 *
 * Returns 503 when the binding is missing (v4 migration not yet applied),
 * mirroring the runner-registry fallback path: clients treat 503 as
 * "config DO unavailable, use env-var defaults" and continue.
 *
 * Phase 2 / ADR-002: when ``originalRequest`` is supplied (PATCH path only),
 * the ``x-actor`` and ``x-actor-kind`` headers from the original Worker
 * request are forwarded to the DO so the audit log captures the caller identity.
 */
async function forwardToConfigStateDo(
  env: Env,
  path: string,
  method: "GET" | "POST",
  body: unknown,
  originalRequest?: Request,
): Promise<Response> {
  if (!env.CONFIG_STATE_DO) {
    return jsonResponse(
      { error: "config_state binding not configured (apply v4 migration)" },
      503,
    );
  }
  const id = env.CONFIG_STATE_DO.idFromName("global-config");
  const stub = env.CONFIG_STATE_DO.get(id);

  // Build actor-header passthrough for PATCH calls that carry audit metadata.
  const actorHeaders: Record<string, string> = {};
  if (originalRequest) {
    const actor = originalRequest.headers.get("x-actor");
    const actorKind = originalRequest.headers.get("x-actor-kind");
    if (actor) actorHeaders["x-actor"] = actor;
    if (actorKind) actorHeaders["x-actor-kind"] = actorKind;
  }

  const init: RequestInit =
    method === "GET"
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json", ...actorHeaders },
          body: JSON.stringify(body ?? {}),
        };
  const upstream = await stub.fetch(`https://do${path}`, init);
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

/**
 * W5.3 — embed the current ConfigState snapshot into a register / heartbeat
 * response so runners pull config without a separate round-trip.
 *
 * Fail-open: if the config DO is unavailable or returns a malformed
 * snapshot, the original response passes through unchanged (clients fall
 * back to env-var defaults). The registry response is the runner's
 * critical path — a config DO outage MUST NOT break heartbeating.
 */
async function embedConfigSnapshot(env: Env, resp: Response): Promise<Response> {
  if (!env.CONFIG_STATE_DO) return resp;
  // Only embed on 2xx responses; 4xx/5xx from the registry already encode
  // a different failure mode and the client should not see a mixed payload.
  if (resp.status >= 300) return resp;
  // Parse the registry payload first so we can fail-open if it isn't JSON.
  let registryBody: Record<string, unknown>;
  try {
    registryBody = (await resp.json()) as Record<string, unknown>;
  } catch {
    return resp;
  }
  try {
    const id = env.CONFIG_STATE_DO.idFromName("global-config");
    const stub = env.CONFIG_STATE_DO.get(id);
    const configResp = await stub.fetch(
      "https://do/do/config", { method: "GET" },
    );
    if (configResp.status === 200) {
      const snap = (await configResp.json()) as ConfigSnapshot & {
        server_time?: number;
      };
      // Strip server_time before embedding — the registry's own
      // server_time is authoritative for the merged response.
      const { server_time: _unused, ...config } = snap;
      void _unused;
      registryBody.config = config;
      // Phase-1 ADR-008 — surface the pipeline pause state at the
      // response root so Python clients see it without diffing
      // `config.values`. Read from the snapshot's `values` map (the
      // operator-set override layer); falling back to env-var defaults
      // is intentionally NOT done here — pause state must always come
      // from an explicit operator action, not a deploy-time default.
      const pausedRaw = snap?.values?.pipeline_paused_until;
      const pausedUntil = typeof pausedRaw === "string"
        ? parseInt(pausedRaw, 10)
        : NaN;
      if (Number.isFinite(pausedUntil) && pausedUntil > 0) {
        registryBody.pipeline_paused_until = pausedUntil;
      }
      const pauseReason = snap?.values?.pipeline_pause_reason;
      if (typeof pauseReason === "string" && pauseReason.length > 0) {
        registryBody.pipeline_pause_reason = pauseReason;
      }
    }
  } catch (err) {
    // Swallow any error: heartbeat must succeed even if config DO is down.
    console.warn("embedConfigSnapshot failed; serving registry-only payload", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return jsonResponse(registryBody, resp.status);
}

/**
 * W5.1 — aggregate live state across every DO into a single JSON
 * snapshot the dashboard SPA can render in one round-trip.
 *
 * Proxy enumeration:
 *   The ProxyCoordinator DO is addressed per-id (`idFromName(proxy_id)`);
 *   there is no master "list of known proxies" registry. The operator
 *   passes the proxy IDs they care about via `?proxy_ids=a,b,c` (comma
 *   separated, max 32). Empty query → snapshot omits the proxies block
 *   (the dashboard SPA shows a hint).
 *
 * Privacy:
 *   Deliberately omits `GlobalLoginState` — the cookie inside it must
 *   NEVER ride along in a dashboard payload (the token-in-URL workflow
 *   exposes the snapshot to browser history + server logs). Operators
 *   needing to inspect login state should use `GET /login_state` with
 *   the standard header auth.
 *
 * Fail-open: each sub-fetch is independent; a single DO timing out
 * surfaces as `null` in its slot rather than failing the whole snapshot.
 */
/**
 * Phase 2 / ADR-004 — fetch the full list of known proxy_ids from
 * RunnerRegistry's proxies_seen table. Used by /ops/snapshot when no
 * explicit ?proxy_ids is given.
 *
 * Fail-open: any error returns an empty list, which the snapshot
 * handler then renders as "no proxies seen yet" instead of crashing.
 *
 * Capped at 100 to bound fan-out cost. Operators with more than 100
 * proxies should be using explicit ?proxy_ids filtering on the
 * dashboard side anyway.
 */
async function fetchSeenProxyIds(env: Env): Promise<string[]> {
  if (!env.RUNNER_REGISTRY_DO) return [];
  try {
    const id = env.RUNNER_REGISTRY_DO.idFromName("runners");
    const stub = env.RUNNER_REGISTRY_DO.get(id);
    const r = await stub.fetch("https://do/do/proxies_seen", { method: "GET" });
    if (r.status !== 200) return [];
    const data = (await r.json()) as {
      proxies?: Array<{ id: string }>;
    };
    return (data.proxies ?? []).map((p) => p.id).slice(0, 100);
  } catch {
    return [];
  }
}

async function aggregateOpsSnapshot(env: Env, url: URL): Promise<Response> {
  const rawIds = (url.searchParams.get("proxy_ids") ?? "").trim();
  let proxyIds: string[] = [];
  if (rawIds) {
    // Caller explicitly listed proxy IDs — honour them (backward compat for
    // external monitoring scripts). Dedup so each proxy DO is contacted once.
    proxyIds = [
      ...new Set(
        rawIds
          .split(",")
          .map((s) => normalizeProxyId(s.trim()))
          .filter((s) => s !== ""),
      ),
    ].slice(0, 32);
  } else {
    // Phase 2 / ADR-004 — auto-enumerate from proxies_seen.
    proxyIds = await fetchSeenProxyIds(env);
  }

  const now = Date.now();

  // Fan out in parallel; each promise resolves to a `{ ok, data }` shape
  // so one failure can't poison Promise.all.
  const [
    runners,
    signals,
    config,
    proxies,
    sessions,
    alerts,
    movieClaimStats,
    workStats,
  ] = await Promise.all([
    snapshotFromRegistry(env, "/do/active_runners"),
    snapshotFromRegistry(env, "/do/signals"),
    snapshotFromConfigState(env),
    snapshotProxies(env, proxyIds),
    // Phase-1 ADR-008 — sessions + alerts surfaces.
    snapshotFromRegistry(env, "/do/sessions"),
    snapshotFromRegistry(env, "/do/alerts"),
    // Phase-3 ADR-008 — MovieClaim + WorkDistributor stats.
    snapshotMovieClaimStats(env),
    snapshotWorkStats(env),
  ]);

  return jsonResponse({
    server_time: now,
    runners,
    signals,
    config,
    proxies,
    sessions,
    alerts,
    movie_claim_stats: movieClaimStats,
    work_stats: workStats,
    // Echo back so the SPA can rebuild the query for refresh links.
    queried_proxy_ids: proxyIds,
  });
}

/**
 * Phase-3 ADR-008 — fan out to every MovieClaim sub-shard for today and
 * sum the count fields. Mirrors `fanOutToAllClaimShards` but as a
 * read-only helper that returns `null` on any failure so a missing
 * binding doesn't break the rest of the snapshot.
 */
async function snapshotMovieClaimStats(env: Env): Promise<unknown> {
  if (!env.MOVIE_CLAIM_DO) return null;
  try {
    const resp = await fanOutToAllClaimShards(
      env, null, "/do/movie_claim/stats", "GET", null,
    );
    if (resp.status !== 200) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

/** Phase-3 ADR-008 — proxy /work/stats so dashboard sees queue depth. */
async function snapshotWorkStats(env: Env): Promise<unknown> {
  if (!env.WORK_DISTRIBUTOR_DO) return null;
  try {
    const id = env.WORK_DISTRIBUTOR_DO.idFromName("global-work");
    const stub = env.WORK_DISTRIBUTOR_DO.get(id);
    const r = await stub.fetch("https://do/do/work/stats", { method: "GET" });
    if (r.status !== 200) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function snapshotFromRegistry(
  env: Env,
  path: string,
): Promise<unknown> {
  if (!env.RUNNER_REGISTRY_DO) return null;
  try {
    const id = env.RUNNER_REGISTRY_DO.idFromName("runners");
    const stub = env.RUNNER_REGISTRY_DO.get(id);
    const r = await stub.fetch(`https://do${path}`, { method: "GET" });
    if (r.status !== 200) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function snapshotFromConfigState(env: Env): Promise<unknown> {
  if (!env.CONFIG_STATE_DO) return null;
  try {
    const id = env.CONFIG_STATE_DO.idFromName("global-config");
    const stub = env.CONFIG_STATE_DO.get(id);
    const r = await stub.fetch("https://do/do/config", { method: "GET" });
    if (r.status !== 200) return null;
    return await r.json();
  } catch {
    return null;
  }
}

async function snapshotProxies(
  env: Env,
  proxyIds: string[],
): Promise<Array<Record<string, unknown>>> {
  if (proxyIds.length === 0) return [];
  const results = await Promise.all(
    proxyIds.map(async (proxyId) => {
      try {
        const id = env.PROXY_DO.idFromName(proxyId);
        const stub = env.PROXY_DO.get(id);
        const r = await stub.fetch("https://do/do/state", { method: "GET" });
        if (r.status !== 200) {
          return { proxy_id: proxyId, error: `status_${r.status}` };
        }
        const data = (await r.json()) as Record<string, unknown>;
        return { proxy_id: proxyId, ...data };
      } catch (err) {
        return {
          proxy_id: proxyId,
          error: err instanceof Error ? err.message : "fetch_failed",
        };
      }
    }),
  );
  return results;
}

/**
 * W5.2 — proxy a request to the singleton WorkDistributor DO.
 *
 * Returns 503 when the binding is missing (v5 migration not yet applied),
 * mirroring the runner-registry / config-state fallback path: clients
 * treat 503 as "work queue not available" and either fall back to local
 * dispatch or fail fast.
 */
async function forwardToWorkDistributorDo(
  env: Env,
  path: string,
  method: "GET" | "POST",
  body: unknown,
): Promise<Response> {
  if (!env.WORK_DISTRIBUTOR_DO) {
    return jsonResponse(
      { error: "work_distributor binding not configured (apply v5 migration)" },
      503,
    );
  }
  const id = env.WORK_DISTRIBUTOR_DO.idFromName("global-work");
  const stub = env.WORK_DISTRIBUTOR_DO.get(id);
  const init: RequestInit =
    method === "GET"
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
        };
  const upstream = await stub.fetch(`https://do${path}`, init);
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

/**
 * W5.5 — rank the supplied proxy IDs by their most-recent
 * ProxyCoordinator health snapshot and return the top-N for selection.
 *
 * Query params:
 *   proxy_ids (required) — comma-separated list, capped at 32.
 *   top_n (optional)     — return only the top N; default = all.
 *   include_unhealthy    — set to "1" to include banned / errored
 *                          proxies in the response (still ranked last).
 *                          Default omits them so the caller can blindly
 *                          take recommendations[0] without checking.
 *
 * Ranking:
 *   1. health.score descending (higher = better)
 *   2. health.latency_ema_ms ascending (faster = better) for ties
 *   3. proxy_id ascending for fully-stable tie-break
 *
 * Returns ``recommendations: []`` (not a 400) when no proxy_ids are
 * supplied so a misconfigured client fails open. Unreachable DOs / no
 * health data yet → score defaults to 0.5 (neutral) so an
 * unseen-but-configured proxy gets some traffic instead of being
 * excluded entirely.
 */
async function recommendProxies(env: Env, url: URL): Promise<Response> {
  const rawIds = (url.searchParams.get("proxy_ids") ?? "").trim();
  const proxyIds = rawIds
    ? [
        ...new Set(
          rawIds
            .split(",")
            .map((s) => normalizeProxyId(s.trim()))
            .filter((s) => s !== ""),
        ),
      ].slice(0, 32)
    : [];
  const topNRaw = parseInt(url.searchParams.get("top_n") ?? "", 10);
  const topN =
    Number.isFinite(topNRaw) && topNRaw > 0 ? topNRaw : proxyIds.length;
  const includeUnhealthy = url.searchParams.get("include_unhealthy") === "1";

  if (proxyIds.length === 0) {
    return jsonResponse({
      recommendations: [],
      queried_proxy_ids: [],
      server_time: Date.now(),
    });
  }

  const states = await snapshotProxies(env, proxyIds);

  interface Recommendation extends RecommendationShadowFields {
    proxy_id: string;
    score: number;
    latency_ema_ms: number;
    success_count: number;
    failure_count: number;
    banned: boolean;
    banned_until: number | null;
    requires_cf_bypass: boolean;
    cf_bypass_until: number | null;
    available: boolean;
    rank_score: number;
    ranking_mode: "shadow" | "policy";
  }

  const baseRanked = states.map((s) => {
    const banned = Boolean(s.banned);
    const requires_cf_bypass = Boolean(s.requires_cf_bypass);
    const healthy = !s.error && !banned;
    // ``health`` is the ProxyHealthSnapshot computed by the DO; missing
    // when the proxy has not yet been leased or returned an error.
    const h =
      typeof s.health === "object" && s.health !== null
        ? (s.health as {
            score?: number;
            latency_ema_ms?: number;
            success_count?: number;
            failure_count?: number;
          })
        : null;
    const score = clampNumber(h?.score, 0.5, 0, 1);
    return {
      proxy_id: String(s.proxy_id),
      score: banned ? -1 : score,
      latency_ema_ms: clampNumber(h?.latency_ema_ms, 0, 0, 60_000),
      success_count: clampNumber(h?.success_count, 0, 0, Number.MAX_SAFE_INTEGER),
      failure_count: clampNumber(h?.failure_count, 0, 0, Number.MAX_SAFE_INTEGER),
      banned,
      banned_until: nullableEpochMs(s.bannedUntil),
      requires_cf_bypass,
      cf_bypass_until: nullableEpochMs(s.cfBypassUntil),
      available: healthy,
    };
  });

  const policyInputs: RecommendationPolicyInput[] = baseRanked.map((r) => ({
    proxy_id: r.proxy_id,
    // Banned proxies carry score = -1; the policy model uses 0 as a neutral
    // prior for them. Callers must identify banned proxies via `available` or
    // `rank_score < 0`, NOT via `heuristic_score` (which is 0, not -1).
    heuristic_score: r.score < 0 ? 0 : r.score,
    latency_ema_ms: r.latency_ema_ms,
    success_count: r.success_count,
    failure_count: r.failure_count,
    banned: r.banned,
    banned_until: r.banned_until,
    requires_cf_bypass: r.requires_cf_bypass,
    cf_bypass_until: r.cf_bypass_until,
    available: r.available,
  }));
  const baseline = computeGlobalRecommendationBaseline(policyInputs);
  const nowMs = Date.now();
  const policyByProxyId = new Map(
    policyInputs.map((input) => [
      input.proxy_id,
      computeRecommendationShadow(input, baseline, nowMs),
    ]),
  );

  const rankingMode = parseRecommendationPolicyMode(env.RECOMMEND_PROXY_POLICY_MODE);
  const explorationFloor = parseExplorationFloor(env);

  const ranked: Recommendation[] = baseRanked.map((r) => {
    const shadow = policyByProxyId.get(r.proxy_id)!;
    // Non-null assertion is safe: proxy_ids is deduped above, so
    // baseRanked and policyInputs share identical, unique proxy_id sets.
    const rankScore = computeRecommendationRankScore({
      heuristic_score: shadow.heuristic_score,
      model_score: shadow.model_score,
      confidence: shadow.confidence,
      available: r.available,
      mode: rankingMode,
      exploration_floor: explorationFloor,
    });
    return {
      ...r,
      ...shadow,
      rank_score: rankScore,
      ranking_mode: rankingMode,
    };
  });

  ranked.sort((a, b) => {
    if (a.rank_score !== b.rank_score) return b.rank_score - a.rank_score;
    if (a.latency_ema_ms !== b.latency_ema_ms) {
      return a.latency_ema_ms - b.latency_ema_ms;
    }
    return a.proxy_id.localeCompare(b.proxy_id);
  });

  const filtered = includeUnhealthy
    ? ranked
    : ranked.filter((r) => r.available);

  const policySummary = computeRecommendationPolicySummary(
    ranked.map((row): RecommendationPolicySummaryInput => ({
      proxy_id: row.proxy_id,
      heuristic_score: row.heuristic_score,
      model_score: row.model_score,
      rank_score: row.rank_score,
      confidence: row.confidence,
      available: row.available,
      reason_code: row.reason_code,
    })),
    rankingMode,
  );

  if (env.LEASE_ANALYTICS) {
    try {
      env.LEASE_ANALYTICS.writeDataPoint({
        blobs: ["recommend_proxy", rankingMode, policySummary.rollout_gate],
        doubles: [
          policySummary.candidate_count,
          policySummary.available_count,
          policySummary.average_confidence,
          policySummary.max_score_delta,
          policySummary.disagreement_count,
          policySummary.global_pool_unstable_count,
        ],
        indexes: ["recommend_proxy"],
      });
    } catch (err) {
      console.warn("recommend_proxy analytics write failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return jsonResponse({
    recommendations: filtered.slice(0, topN),
    queried_proxy_ids: proxyIds,
    server_time: Date.now(),
    policy_summary: policySummary,
  });
}

function clampNumber(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function nullableEpochMs(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function parseExplorationFloor(env: Env): number {
  const raw = env.RECOMMEND_PROXY_EXPLORATION_FLOOR;
  const n = raw === undefined || raw === "" ? 0.02 : Number(raw);
  if (!Number.isFinite(n)) return 0.02;
  return Math.min(0.2, Math.max(0, n));
}

/**
 * W5.1 — dispatch the dashboard's public surface (no Bearer header
 * required because we ARE the auth gate). Renders the login form when
 * the dashboard session cookie is absent / invalid; renders the
 * dashboard SPA when the cookie verifies.
 *
 * Three routes flow through here:
 *   - GET  /                  — root domain alias for /dashboard
 *   - GET  /dashboard         — explicit dashboard route
 *   - POST /dashboard/login   — password form submission
 */
async function handleDashboardPublic(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  if (
    url.pathname === "/dashboard/login" &&
    request.method === "POST"
  ) {
    return await handleDashboardLogin(request, env, url);
  }
  if (request.method !== "GET") {
    return jsonResponse({ error: "method not allowed" }, 405);
  }
  const cookie = readCookie(request, DASHBOARD_COOKIE_NAME);
  const valid = await verifyDashboardCookie(env, cookie);
  const html = valid
    ? renderDashboardHtml(url)
    : renderLoginHtml(url, env, undefined);
  return new Response(html, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // Browsers should never see this rendered inside a frame on another
      // origin — defence-in-depth against clickjacking attacks against
      // the login form.
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * Process a password submission. Accepts either application/json
 * (``{password: ...}``) or application/x-www-form-urlencoded
 * (``password=...``) so a no-JS browser submission still works.
 *
 * On success: redirect to /, with the signed session cookie.
 * On failure: re-render the login form with an inline error.
 *
 * Two failure modes are surfaced verbatim ("invalid password",
 * "dashboard not configured") because they correspond to operator
 * misconfiguration; the response itself is constant-status (200) so
 * automated scrapers can't easily distinguish them, and the 1-second
 * sleep on every failure path bounds brute-force throughput.
 */
async function handleDashboardLogin(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const errorRender = async (msg: string): Promise<Response> => {
    // Burn ~750 ms on every failed login to cap brute-force throughput
    // to ~80 attempts/minute even from a single isolate. Combined with
    // W5.6 rate-limit (1000 req/min keyed by "dashboard"), an attacker
    // gets at most ~1000/min total before being throttled.
    await new Promise((r) => setTimeout(r, 750));
    return new Response(renderLoginHtml(url, env, msg), {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "referrer-policy": "no-referrer",
      },
    });
  };

  const expected = env.DASHBOARD_PASSWORD;
  if (!expected) {
    return errorRender("Dashboard password is not configured on the Worker.");
  }

  let provided = "";
  const ctype = (request.headers.get("content-type") ?? "").toLowerCase();
  if (ctype.includes("application/json")) {
    try {
      const body = (await request.json()) as { password?: unknown };
      if (typeof body?.password === "string") provided = body.password;
    } catch {
      /* fall through; provided stays "" */
    }
  } else {
    // Default: form-encoded (HTML <form> POST).
    try {
      const text = await request.text();
      const params = new URLSearchParams(text);
      provided = params.get("password") ?? "";
    } catch {
      /* fall through */
    }
  }
  if (!provided) {
    return errorRender("Please enter a password.");
  }
  if (!constantTimeEqual(provided, expected)) {
    return errorRender("Invalid password.");
  }

  const ttl = resolveDashboardSessionTtlSec(env);
  const cookieValue = await buildDashboardCookie(env, ttl);
  const cookie = [
    `${DASHBOARD_COOKIE_NAME}=${cookieValue}`,
    `Max-Age=${ttl}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Secure",
  ].join("; ");
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "set-cookie": cookie,
      "cache-control": "no-store",
    },
  });
}

/**
 * Clear the dashboard session cookie. Returns the operator to /, where
 * the login form will render on the next request because the cookie is
 * now expired.
 */
function handleDashboardLogout(): Response {
  const cookie = [
    `${DASHBOARD_COOKIE_NAME}=`,
    "Max-Age=0",
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Secure",
  ].join("; ");
  return new Response(null, {
    status: 303,
    headers: {
      location: "/",
      "set-cookie": cookie,
      "cache-control": "no-store",
    },
  });
}

/**
 * Render the login form. ``errorMessage`` (if set) is shown inline
 * above the password field. The form posts to ``/dashboard/login``
 * as ``application/x-www-form-urlencoded`` so it works with no JS.
 */
function renderLoginHtml(
  _url: URL,
  _env: Env,
  errorMessage: string | undefined,
): string {
  const errorBlock = errorMessage
    ? `<div class="alert">${escapeHtmlForServer(errorMessage)}</div>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<title>Sign in · Proxy Coordinator</title>
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>${commonDashboardStyles()}
  .login-shell {
    min-height: 100vh; display:flex; align-items:center; justify-content:center;
    background:
      radial-gradient(1100px 600px at 80% -10%, rgba(56, 189, 248, 0.08), transparent 60%),
      radial-gradient(900px 500px at -10% 110%, rgba(168, 85, 247, 0.07), transparent 60%),
      var(--bg);
  }
  .card {
    width: 380px; padding: 32px; background: var(--card-bg);
    border: 1px solid var(--border); border-radius: 14px;
    box-shadow: 0 20px 50px -20px rgba(0,0,0,0.7);
  }
  .brand { display:flex; align-items:center; gap:10px; margin-bottom: 22px; }
  .brand .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 12px var(--ok); }
  .brand .title { font-size: 14px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--text); }
  .brand .sub { font-size: 11px; color: var(--muted); margin-left: auto; }
  h2 { margin: 0 0 6px; font-size: 20px; color: var(--text); }
  .lead { color: var(--muted); font-size: 13px; margin: 0 0 22px; line-height: 1.5; }
  label { display:block; font-size:11px; text-transform:uppercase; letter-spacing:0.06em; color: var(--muted); margin-bottom: 6px; }
  input[type="password"] {
    width: 100%; padding: 11px 14px; font-size: 14px; border-radius: 8px;
    background: var(--input-bg); border: 1px solid var(--border); color: var(--text);
    box-sizing: border-box; outline: none; transition: border-color .15s;
  }
  input[type="password"]:focus { border-color: var(--accent); }
  button {
    width: 100%; margin-top: 18px; padding: 11px 14px; font-size: 14px; font-weight: 500;
    border: none; border-radius: 8px; cursor: pointer;
    background: linear-gradient(180deg, var(--accent), var(--accent-dim));
    color: #0a0e14; transition: filter .15s;
  }
  button:hover { filter: brightness(1.08); }
  button:active { filter: brightness(0.95); }
  .alert {
    margin: -6px 0 16px; padding: 10px 12px; font-size: 12px; color: var(--bad);
    background: rgba(248, 113, 113, 0.08); border: 1px solid rgba(248, 113, 113, 0.25);
    border-radius: 6px;
  }
  .foot { margin-top: 18px; font-size: 11px; color: var(--muted); text-align:center; }
  .foot code { background: var(--input-bg); padding: 1px 5px; border-radius: 3px; }
</style></head>
<body>
<div class="login-shell">
  <div class="card">
    <div class="brand">
      <span class="dot"></span>
      <span class="title">Proxy Coordinator</span>
      <span class="sub">ops</span>
    </div>
    <h2>Sign in</h2>
    <p class="lead">Enter the operator dashboard password to access live runner state, signals, and config.</p>
    ${errorBlock}
    <form method="POST" action="/dashboard/login" autocomplete="off">
      <label for="password">Password</label>
      <input id="password" type="password" name="password" autofocus required />
      <button type="submit">Sign in</button>
    </form>
    <div class="foot">Configure with <code>wrangler secret put DASHBOARD_PASSWORD</code></div>
  </div>
</div>
</body></html>`;
}

/**
 * Render the dashboard SPA. Reads the operator session cookie that
 * was set by ``/dashboard/login``; uses ``credentials: same-origin``
 * on every fetch so the cookie rides along automatically.
 */
function resolveClaimShard(rawDate?: string | null): string {
  const cleaned =
    rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())
      ? rawDate.trim()
      : currentSingaporeDate();
  return cleaned;
}

const DEFAULT_NUM_CLAIM_SHARDS = 4;

function getNumClaimShards(env: Env): number {
  const n = parseInt(env.NUM_CLAIM_SHARDS || "", 10);
  return Number.isFinite(n) && n >= 1 ? n : DEFAULT_NUM_CLAIM_SHARDS;
}

function hrefShardIndex(href: string, numShards: number): number {
  let h = 0;
  for (let i = 0; i < href.length; i++) {
    h = ((h << 5) - h + href.charCodeAt(i)) | 0;
  }
  return Math.abs(h) % numShards;
}

function resolveClaimShardForHref(
  env: Env,
  rawDate: string | undefined | null,
  href: string,
): string {
  const n = getNumClaimShards(env);
  if (n <= 1) return resolveClaimShard(rawDate);
  return `${resolveClaimShard(rawDate)}-${hrefShardIndex(href, n)}`;
}

async function fanOutToAllClaimShards(
  env: Env,
  rawDate: string | undefined | null,
  path: string,
  method: "GET" | "POST",
  body: unknown,
): Promise<Response> {
  const n = getNumClaimShards(env);
  const baseShard = resolveClaimShard(rawDate);
  const shardIds =
    n <= 1
      ? [baseShard]
      : [baseShard, ...Array.from({ length: n }, (_, i) => `${baseShard}-${i}`)];
  const responses = await Promise.all(
    shardIds.map((id) =>
      forwardToMovieClaimDo(env, id, path, method, body),
    ),
  );
  for (const r of responses) {
    if (r.status >= 400) return r;
  }
  const dataArr = await Promise.all(
    responses.map((r) => r.json() as Promise<Record<string, unknown>>),
  );
  const merged: Record<string, unknown> = {};
  let maxServerTime = 0;
  for (const data of dataArr) {
    for (const [key, val] of Object.entries(data)) {
      if (key === "server_time") {
        maxServerTime = Math.max(maxServerTime, Number(val) || 0);
      } else if (typeof val === "number") {
        merged[key] = ((merged[key] as number) || 0) + val;
      } else if (!(key in merged)) {
        merged[key] = val;
      }
    }
  }
  merged.server_time = maxServerTime;
  return jsonResponse(merged);
}

function currentSingaporeDate(): string {
  // Asia/Singapore is UTC+08:00 and DST-free, so a fixed offset is exact.
  // Avoiding `Intl.DateTimeFormat` here keeps the path allocator-free and
  // sidesteps a workerd IANA tz-data dependency.
  const now = new Date(Date.now() + 8 * 60 * 60_000);
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * W5.7 / ADR-003 — proxy a request to the singleton MetricsState DO.
 *
 * Returns 503 when the binding is missing (v6 migration not yet applied).
 * Body buffering mirrors the other forwardTo* helpers to avoid leaking
 * the DO's SQLite storage frame across the JSRPC boundary.
 */
async function forwardToMetricsStateDo(
  env: Env,
  path: string,
  method: "GET" | "POST",
  body: unknown,
): Promise<Response> {
  if (!env.METRICS_STATE_DO) {
    return jsonResponse(
      { error: "metrics_state binding not configured (apply v6 migration)" },
      503,
    );
  }
  const id = env.METRICS_STATE_DO.idFromName("global-metrics");
  const stub = env.METRICS_STATE_DO.get(id);
  const init: RequestInit =
    method === "GET"
      ? { method: "GET" }
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body ?? {}),
        };
  const upstream = await stub.fetch(`https://do${path}`, init);
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: upstream.headers,
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
