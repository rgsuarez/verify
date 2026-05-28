import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Tiny local HTTP server that serves a fixed HTML body with controllable
 * response headers. Used by integration tests to drive `verify run` against
 * a deterministic surface without touching the public internet.
 *
 * Exposes a single `/` route. All other paths get the same body. Response
 * headers are set per-test so we can induce security-headers check FAILs
 * (no HSTS) or keep them PASS (full security-headers set).
 *
 * v0.12.0 extension: optional `corsConfig` for cors-config integration
 * tests. When present, the server treats OPTIONS requests as CORS
 * preflights and emits Access-Control-* headers per the chosen policy
 * mode (clean | broken | reflective).
 *
 * Lifetime: started in `beforeAll`, stopped in `afterAll`. Fast.
 */
export type CorsServerMode =
  /** Properly configured allowlist — Probe A passes, Probe B rejected. */
  | "clean"
  /** No CORS middleware — Probe A FAILs (the shiftscheduler bug). */
  | "broken"
  /** Reflects whatever Origin header it sees — Probe A passes, Probe B catches. */
  | "reflective";

export interface CorsServerConfig {
  mode: CorsServerMode;
  /** Allowed origin string (used in `clean` mode). */
  allowed_origin?: string;
  /** Methods to advertise (used in `clean` and `reflective` modes). Default 'GET, POST, PUT, DELETE'. */
  allowed_methods?: string;
  /** Headers to advertise (used in `clean` and `reflective` modes). Default 'authorization, content-type'. */
  allowed_headers?: string;
}

export interface FixtureServerOptions {
  html: string;
  /** Extra response headers on GET. `content-type: text/html` is always set. */
  headers?: Record<string, string>;
  /** When set, OPTIONS requests are handled as CORS preflights. */
  corsConfig?: CorsServerConfig;
}

export interface FixtureServer {
  url: string;
  close: () => Promise<void>;
}

export function startFixtureServer(opts: FixtureServerOptions): Promise<FixtureServer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server: Server = createServer((req, res) => {
      if (req.method === "OPTIONS" && opts.corsConfig !== undefined) {
        const corsHeaders = computeCorsHeaders(req.headers["origin"] as string | undefined, opts.corsConfig);
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      const headers: Record<string, string> = {
        "content-type": "text/html; charset=utf-8",
        ...(opts.headers ?? {}),
      };
      res.writeHead(200, headers);
      res.end(opts.html);
    });
    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolvePromise({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

function computeCorsHeaders(
  requestOrigin: string | undefined,
  cfg: CorsServerConfig,
): Record<string, string> {
  const methods = cfg.allowed_methods ?? "GET, POST, PUT, DELETE";
  const headers = cfg.allowed_headers ?? "authorization, content-type";

  if (cfg.mode === "broken") {
    // Server has no CORS middleware. Emit nothing.
    return {};
  }

  if (cfg.mode === "reflective" && requestOrigin !== undefined) {
    return {
      "access-control-allow-origin": requestOrigin,
      "access-control-allow-methods": methods,
      "access-control-allow-headers": headers,
    };
  }

  if (cfg.mode === "clean") {
    const expected = cfg.allowed_origin ?? "";
    if (requestOrigin !== expected) {
      // Server denies disallowed origins.
      return {};
    }
    return {
      "access-control-allow-origin": expected,
      "access-control-allow-methods": methods,
      "access-control-allow-headers": headers,
    };
  }

  return {};
}

/**
 * Canonical "clean" HTML — every universal check should PASS against it.
 * No forbidden tokens, no template leaks, has title + meta description +
 * canonical link + OG tags + a JSON-LD block.
 */
export const CLEAN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Fixture</title>
  <meta name="description" content="Integration-test fixture page for verify." />
  <link rel="canonical" href="http://127.0.0.1/" />
  <meta property="og:title" content="Fixture" />
  <meta property="og:description" content="Test page." />
  <meta property="og:image" content="http://127.0.0.1/og.png" />
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Organization",
      "name": "Verify Integration Fixture",
      "url": "http://127.0.0.1/"
    }
  </script>
</head>
<body>
  <main>
    <h1>Fixture</h1>
    <p>verify integration test fixture page.</p>
  </main>
</body>
</html>`;

/**
 * Canonical set of response headers that satisfies the default
 * security-headers check (HSTS, XCTO, referrer-policy; no X-Powered-By /
 * no Server leak).
 */
export const CLEAN_SECURITY_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};
