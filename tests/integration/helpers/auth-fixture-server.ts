import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * Multi-route fixture server with a working login flow + cookie-session
 * middleware. Drives auth-session-reuse integration tests.
 *
 * Routes (defined per server instance):
 *   GET  /login        — login form (HTML configurable)
 *   POST /login        — accepts any credentials, sets Set-Cookie: session=...,
 *                        302-redirects to redirect_after_login (default /dashboard)
 *   GET  <protected>   — returns the route's HTML body when cookie is present;
 *                        302-redirects to /login otherwise
 *   GET  <public>      — returns the route's HTML body unconditionally
 *
 * Headers: a sensible default set (HSTS, XCTO, referrer-policy) is added so
 * security-headers doesn't drown out the real signal we're testing.
 */

export interface RouteHtml {
  /** Path. Must start with /. */
  path: string;
  /** HTML body returned to GETs. */
  html: string;
  /** When true, GET requires the session cookie; otherwise redirects to /login. */
  protected?: boolean;
}

export interface AuthFixtureOptions {
  /** Public + protected routes. Order doesn't matter; lookup is by exact path. */
  routes: RouteHtml[];
  /** HTML body of the GET /login page. Must contain a form with email + password + submit. */
  loginHtml: string;
  /** Path the POST /login redirects to on success. Default '/dashboard'. */
  redirectAfterLogin?: string;
  /** Cookie name + value to set on successful login. Default { name: 'session', value: 'abc123' }. */
  sessionCookie?: { name: string; value: string };
  /** Extra response headers on every GET. content-type defaults to text/html. */
  headers?: Record<string, string>;
}

export interface AuthFixtureServer {
  url: string;
  close: () => Promise<void>;
}

const DEFAULT_HEADERS: Record<string, string> = {
  "strict-transport-security": "max-age=63072000; includeSubDomains; preload",
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

export function startAuthFixtureServer(opts: AuthFixtureOptions): Promise<AuthFixtureServer> {
  const sessionCookie = opts.sessionCookie ?? { name: "session", value: "abc123" };
  const redirectAfterLogin = opts.redirectAfterLogin ?? "/dashboard";
  const routesByPath = new Map(opts.routes.map((r) => [r.path, r]));

  return new Promise((resolvePromise, rejectPromise) => {
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const path = (req.url ?? "/").split("?")[0]!;
      const method = req.method ?? "GET";

      // POST /login — accept any creds, set cookie, redirect.
      if (method === "POST" && path === "/login") {
        // Drain the body so the connection completes, then redirect with
        // the session cookie. We don't validate creds — any accept; the
        // fixture exists to test storageState plumbing, not real auth.
        req.on("data", () => {});
        req.on("end", () => {
          res.writeHead(302, {
            "set-cookie": `${sessionCookie.name}=${sessionCookie.value}; Path=/; HttpOnly; SameSite=Lax`,
            location: redirectAfterLogin,
          });
          res.end();
        });
        return;
      }

      // GET /login — serve the login form.
      if (method === "GET" && path === "/login") {
        writeHtml(res, opts.loginHtml, opts.headers);
        return;
      }

      // GET <other> — match against routes.
      if (method === "GET") {
        const route = routesByPath.get(path);
        if (route === undefined) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
          return;
        }
        if (route.protected === true) {
          const cookies = parseCookies(req.headers["cookie"]);
          if (cookies[sessionCookie.name] !== sessionCookie.value) {
            res.writeHead(302, { location: "/login" });
            res.end();
            return;
          }
        }
        writeHtml(res, route.html, opts.headers);
        return;
      }

      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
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

function writeHtml(res: ServerResponse, html: string, extraHeaders?: Record<string, string>): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    ...DEFAULT_HEADERS,
    ...(extraHeaders ?? {}),
  });
  res.end(html);
}

function parseCookies(header: string | undefined): Record<string, string> {
  if (header === undefined) return {};
  const out: Record<string, string> = {};
  for (const pair of header.split(";")) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k !== "") out[k] = v;
  }
  return out;
}

/**
 * A login HTML body whose form satisfies the auth-form.ts selector chains:
 *   - input[type=email] (or [name=email])
 *   - input[type=password]
 *   - button[type=submit] (text "Sign in")
 */
export const STANDARD_LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Sign in</title>
  <meta name="description" content="Login fixture for verify integration tests." />
  <link rel="canonical" href="http://127.0.0.1/login" />
</head>
<body>
  <main>
    <h1>Sign in</h1>
    <form method="post" action="/login">
      <input name="email" type="email" autocomplete="email" required />
      <input name="password" type="password" autocomplete="current-password" required />
      <button type="submit">Sign in</button>
    </form>
  </main>
</body>
</html>`;

/**
 * A clean dashboard HTML body. Carries `[data-testid=dashboard]` for the
 * default success_selector used by the auth fixture.
 */
export const STANDARD_DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Dashboard</title>
  <meta name="description" content="Authenticated dashboard fixture." />
  <link rel="canonical" href="http://127.0.0.1/dashboard" />
</head>
<body>
  <main>
    <h1 data-testid="dashboard">Dashboard</h1>
    <p>You are signed in.</p>
  </main>
</body>
</html>`;

/**
 * A protected page that throws a TypeError synchronously during script
 * execution. The fixture wraps the throw inside a function named
 * `AgreementCard` so the V8 stack frame carries the correct function name
 * (the consumer-visible signal).
 */
export const REACT_MOUNT_ERROR_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Agreements</title>
  <meta name="description" content="Authenticated agreements fixture (mount-time crash)." />
  <link rel="canonical" href="http://127.0.0.1/agreements" />
</head>
<body>
  <main id="root">
    <h1>Loading…</h1>
  </main>
  <script>
    function Agreements() {
      AgreementCard(undefined);
    }
    function AgreementCard(data) {
      // GSI filter let an unexpected row type through; data was undefined;
      // .slice() throws.
      var first = data.slice(0, 5);
      console.log(first);
    }
    Agreements();
  </script>
</body>
</html>`;
