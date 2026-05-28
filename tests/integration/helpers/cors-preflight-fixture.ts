import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * v0.14.1 — fixture server for cors-preflight tests.
 *
 * Three modes drive every classification path the check supports:
 *
 *   "good"           → 204 + correct CORS headers (ACAO=request origin, ACAM
 *                      lists POST + GET + OPTIONS, ACAH lists authorization +
 *                      content-type). Probe PASSes.
 *   "any-method-405" → 405 + Allow:`GET, POST` (no OPTIONS). The eleet-esign
 *                      footgun: AWS API Gateway HTTP API HttpMethod.ANY routes
 *                      capture OPTIONS and forward to a Lambda that doesn't
 *                      handle them. Probe FAILs with `http_method_any_captures_options`.
 *   "acao-mismatch"  → 200 + ACAO that doesn't match request origin. Probe
 *                      FAILs with `origin_not_in_allowlist`.
 *   "acao-missing"   → 204 + no ACAO header. Probe FAILs with `acao_missing`.
 *   "acam-missing"   → 204 + ACAO correct but no POST in ACAM. Probe FAILs
 *                      with `acam_missing_method` when probe.expect requires it.
 *   "acah-missing"   → 204 + ACAO correct but no `x-csrf-token` in ACAH. Probe
 *                      FAILs with `acah_missing_header` when probe.expect requires it.
 *
 * The mode is mutable per server instance — flip it between probes to test
 * lifecycle (good→bad / bad→good).
 */

export type CorsPreflightMode =
  | "good"
  | "any-method-405"
  | "acao-mismatch"
  | "acao-missing"
  | "acam-missing"
  | "acah-missing";

export interface CorsPreflightFixtureServer {
  url: string;
  setMode: (mode: CorsPreflightMode) => void;
  close: () => Promise<void>;
}

export function startCorsPreflightFixture(initialMode: CorsPreflightMode = "good"): Promise<CorsPreflightFixtureServer> {
  let mode: CorsPreflightMode = initialMode;

  return new Promise((resolvePromise, rejectPromise) => {
    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== "OPTIONS") {
        res.writeHead(405, { allow: "OPTIONS", "content-type": "text/plain" });
        res.end("only OPTIONS supported by this fixture");
        return;
      }
      const reqOrigin = (req.headers["origin"] as string | undefined) ?? "";
      respondPerMode(res, reqOrigin, mode);
    });
    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolvePromise({
        url: `http://127.0.0.1:${addr.port}`,
        setMode: (m) => {
          mode = m;
        },
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

function respondPerMode(res: ServerResponse, reqOrigin: string, mode: CorsPreflightMode): void {
  switch (mode) {
    case "good":
      res.writeHead(204, {
        "access-control-allow-origin": reqOrigin,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    case "any-method-405":
      // The footgun signature: 405 + enumerated non-OPTIONS methods in Allow.
      res.writeHead(405, {
        allow: "GET, POST",
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ message: "Method not allowed" }));
      return;
    case "acao-mismatch":
      res.writeHead(200, {
        "access-control-allow-origin": "https://other.example",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      });
      res.end();
      return;
    case "acao-missing":
      // Server returns 204 — preflight status passes — but no ACAO header.
      // Browser would still block; check must catch.
      res.writeHead(204, {});
      res.end();
      return;
    case "acam-missing":
      res.writeHead(204, {
        "access-control-allow-origin": reqOrigin,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      });
      res.end();
      return;
    case "acah-missing":
      res.writeHead(204, {
        "access-control-allow-origin": reqOrigin,
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      });
      res.end();
      return;
  }
}
