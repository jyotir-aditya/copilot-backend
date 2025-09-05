import {
  createLocalJWKSet,
  jwtVerify,
  JWTPayload,
  decodeProtectedHeader,
} from "jose";
import { createClient } from "@supabase/supabase-js";
import type { Context, Next } from "hono";
import type { CloudflareBindings } from "../types";

export type AuthedVariables = { userId: string };

export function authJwt() {
  return async (
    c: Context<{ Bindings: CloudflareBindings; Variables: AuthedVariables }>,
    next: Next
  ) => {
    const header = c.req.header("Authorization");
    if (!header?.startsWith("Bearer ")) {
      console.warn("[authJwt] missing/invalid Authorization header");
      return c.json(
        { error: "Authentication required", code: "UNAUTHORIZED" },
        401
      );
    }

    const token = header.slice(7);
    const expectedIssuer = `${c.env.SUPABASE_URL}/auth/v1`;

    try {
      const h = decodeProtectedHeader(token);
      const alg = (h.alg || "") as string;
      let verifiedPayload: JWTPayload | undefined;

      if (alg.startsWith("HS")) {
        if (c.env.SUPABASE_JWT_SECRET && c.env.SUPABASE_JWT_SECRET.length > 0) {
          const secret = new TextEncoder().encode(c.env.SUPABASE_JWT_SECRET);
          ({ payload: verifiedPayload } = await jwtVerify(token, secret, {
            issuer: expectedIssuer,
          }));
        } else {
          console.warn(
            "[authJwt] HS* token but SUPABASE_JWT_SECRET not set, falling back to /auth/v1/user"
          );
          const url = new URL("/auth/v1/user", c.env.SUPABASE_URL).toString();
          const resp = await fetch(url, {
            headers: {
              Authorization: `Bearer ${token}`,
              apikey: c.env.SUPABASE_ANON_KEY,
            },
          });
          if (!resp.ok) {
            const txt = await resp.text();
            console.error("[authJwt] remote validation failed", {
              status: resp.status,
              preview: txt.slice(0, 200),
            });
            return c.json(
              { error: "Invalid token", code: "UNAUTHORIZED" },
              401
            );
          }
          const user = (await resp.json()) as
            | { id?: string; sub?: string }
            | Record<string, any>;
          const uid = (user as any).id || (user as any).sub;
          if (!uid)
            return c.json(
              { error: "Invalid token", code: "UNAUTHORIZED" },
              401
            );
          c.set("userId", String(uid));
          await next();
          return;
        }
      } else {
        const jwks = await getSupabaseJWKS(c.env);
        const JWKS = createLocalJWKSet(jwks as any);
        ({ payload: verifiedPayload } = await jwtVerify(token, JWKS, {
          issuer: expectedIssuer,
        }));
      }

      const sub = verifiedPayload?.sub;
      if (!sub)
        return c.json({ error: "Invalid token", code: "UNAUTHORIZED" }, 401);
      c.set("userId", sub);
      await next();
    } catch (e) {
      console.error("[authJwt] verification error:", e);
      // Fallback: use Supabase auth.getUser(token) to verify remotely
      try {
        const supabase = createClient(
          c.env.SUPABASE_URL,
          c.env.SUPABASE_ANON_KEY,
          {
            auth: {
              persistSession: false,
              autoRefreshToken: false,
              detectSessionInUrl: false,
            },
          }
        );
        const { data, error } = await supabase.auth.getUser(token);
        if (!error && data?.user) {
          c.set("userId", data.user.id);
          await next();
          return;
        }
        console.warn("[authJwt] supabase getUser fallback failed", { error });
      } catch (supaErr) {
        console.warn("[authJwt] supabase getUser fallback error", supaErr);
      }
      // Probe likely endpoints for easier debugging
      try {
        const discoveryUrl = new URL(
          "/auth/v1/.well-known/openid-configuration",
          c.env.SUPABASE_URL
        ).toString();
        const wellKnownJwks = new URL(
          "/auth/v1/.well-known/jwks.json",
          c.env.SUPABASE_URL
        ).toString();
        const legacyJwks = new URL(
          "/auth/v1/keys",
          c.env.SUPABASE_URL
        ).toString();
        const [dResp, wResp, lResp] = await Promise.allSettled([
          fetch(discoveryUrl),
          fetch(wellKnownJwks),
          fetch(legacyJwks, { headers: { apikey: c.env.SUPABASE_ANON_KEY } }),
        ]);
        const unwrap = async (r: PromiseSettledResult<Response>) => {
          if (r.status !== "fulfilled")
            return { status: "error", error: String(r.reason) };
          const rs = r.value;
          const body = await rs.text();
          return {
            status: rs.status,
            ok: rs.ok,
            bodyPreview: body.slice(0, 200),
          };
        };
        const d = await unwrap(dResp as PromiseSettledResult<Response>);
        const w = await unwrap(wResp as PromiseSettledResult<Response>);
        const l = await unwrap(lResp as PromiseSettledResult<Response>);
        console.error("[authJwt] JWKS probe", {
          supabaseUrl: c.env.SUPABASE_URL,
          discovery: { url: discoveryUrl, ...d },
          wellKnown: { url: wellKnownJwks, ...w },
          legacy: { url: legacyJwks, ...l },
        });
      } catch (probeErr) {
        console.error("[authJwt] JWKS probe failed:", probeErr);
      }
      return c.json({ error: "Invalid token", code: "UNAUTHORIZED" }, 401);
    }
  };
}

// In-memory JWKS cache per isolate
let __jwksCache: { value: unknown; expiresAt: number } | null = null;
async function getSupabaseJWKS(env: CloudflareBindings) {
  const now = Date.now();
  if (__jwksCache && __jwksCache.expiresAt > now) return __jwksCache.value;

  // Preferred: OIDC discovery -> jwks_uri
  const discoveryUrl = new URL(
    "/auth/v1/.well-known/openid-configuration",
    env.SUPABASE_URL
  ).toString();
  console.log("[authJwt] fetching OIDC discovery", { url: discoveryUrl });
  let resp: Response | null = null;
  let jwksUrl: string | null = null;
  try {
    const d = await fetch(discoveryUrl);
    if (d.ok) {
      const info = (await d.json()) as Record<string, unknown>;
      jwksUrl =
        typeof info.jwks_uri === "string" ? (info.jwks_uri as string) : null;
      if (jwksUrl) {
        console.log("[authJwt] resolved jwks_uri from discovery", { jwksUrl });
        resp = await fetch(jwksUrl);
      } else {
        console.warn("[authJwt] discovery missing jwks_uri, will fallback");
      }
    } else {
      const txt = await d.text();
      console.warn("[authJwt] discovery not OK", {
        status: d.status,
        preview: txt.slice(0, 120),
      });
    }
  } catch (err) {
    console.warn("[authJwt] discovery fetch error, will fallback", err);
  }

  if (!resp || !resp.ok) {
    const wellKnown = new URL(
      "/auth/v1/.well-known/jwks.json",
      env.SUPABASE_URL
    ).toString();
    console.log("[authJwt] fetching JWKS (well-known)", { url: wellKnown });
    resp = await fetch(wellKnown);
  }
  if (!resp || !resp.ok) {
    const legacy = new URL("/auth/v1/keys", env.SUPABASE_URL).toString();
    console.log("[authJwt] fetching JWKS (legacy)", { url: legacy });
    resp = await fetch(legacy, { headers: { apikey: env.SUPABASE_ANON_KEY } });
  }
  if (!resp || !resp.ok) {
    const preview = resp ? (await resp.text()).slice(0, 200) : "no response";
    console.error("[authJwt] JWKS fetch failed", {
      tried: { discoveryUrl, jwksUrl },
      status: resp?.status,
      bodyPreview: preview,
    });
    throw new Error(`JWKS fetch failed`);
  }
  const json = await resp.json();
  __jwksCache = { value: json, expiresAt: now + 10 * 60 * 1000 };
  return json;
}
