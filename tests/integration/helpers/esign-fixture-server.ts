import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * v0.15.0 — combined fixture for the signing-ceremony-happy-path check.
 *
 * Mocks BOTH:
 *   1. The Producer API endpoints (POST /v1/ceremonies, POST /v1/ceremonies/{id}/cancel).
 *      Returns a CreatedCeremony with a `signUrl` that points back at THIS
 *      same fixture server's `/sign/<token>` route. This means the check
 *      can be driven entirely against one local server with no AWS.
 *   2. The signer-facing UI at `/sign/<token>`. Three modes simulate the
 *      three failure templates from the spec:
 *
 *        "good"                  — UI loads, drives through happily, success.
 *        "structural-violation"  — POST /sign returns 400 with the canonical
 *                                  "structural violation: ... not yet saved
 *                                  for this signer" body. Drives the
 *                                  web_layer_missing_savefields_call_before_commitsignature
 *                                  classification.
 *        "skeleton-stuck"        — UI renders "Loading your signing ceremony"
 *                                  forever. Drives the
 *                                  skeleton_loading_ui_not_hidden_after_hydration
 *                                  classification.
 *
 * The fixture's UI is a single static page with inline JavaScript that
 * sequences clicks and POSTs. It uses the exact selectors the check probes
 * for (data-testid="ceremony-success" etc.).
 *
 * The fixture's Producer API does NOT validate IAM sigv4 signatures — tests
 * provide fake AWS credentials via env vars (AWS_ACCESS_KEY_ID=test
 * AWS_SECRET_ACCESS_KEY=test) so the SignatureV4 signer happily signs
 * requests that the fixture happily ignores.
 */

export type EsignFixtureMode = "good" | "structural-violation" | "skeleton-stuck";

export interface EsignFixtureServer {
  url: string;
  setMode: (mode: EsignFixtureMode) => void;
  /** Number of POST /cancel calls the fixture has received — verifies cleanup discipline. */
  cancelCount: () => number;
  close: () => Promise<void>;
}

const STRUCTURAL_VIOLATION_BODY = JSON.stringify({
  error: "structural_violation",
  message: "structural violation: required field 'signer1_signature' is not yet saved for this signer",
});

export function startEsignFixture(initialMode: EsignFixtureMode = "good"): Promise<EsignFixtureServer> {
  let mode: EsignFixtureMode = initialMode;
  let cancels = 0;
  let nextCeremonyId = 1;

  return new Promise((resolvePromise, rejectPromise) => {
    const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
      const path = url.pathname;
      const method = req.method ?? "GET";

      // POST /v1/ceremonies — allocate
      if (method === "POST" && path === "/v1/ceremonies") {
        await drainBody(req);
        const id = `ceremony-${nextCeremonyId++}`;
        const token = `tok-${id}`;
        const baseUrl = `http://${req.headers.host ?? "127.0.0.1"}`;
        const body = {
          ceremonyId: id,
          status: "PENDING",
          purpose: "verify-smoke",
          createdAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          signers: [
            {
              signerId: `${id}-s1`,
              role: "signer1",
              legalName: "Verify Signer One",
              email: "verify-runner@verify.eleet.ai",
              status: "PENDING",
              signUrl: `${baseUrl}/sign/${token}`,
            },
            {
              signerId: `${id}-s2`,
              role: "signer2",
              legalName: "Verify Signer Two",
              email: "verify-runner@verify.eleet.ai",
              status: "PENDING",
              signUrl: `${baseUrl}/sign/${token}-2`,
            },
          ],
        };
        respondJson(res, 200, body);
        return;
      }

      // POST /v1/ceremonies/{id}/cancel
      if (method === "POST" && /^\/v1\/ceremonies\/[^/]+\/cancel$/.test(path)) {
        cancels++;
        respondJson(res, 200, { ceremonyId: path.split("/")[3], status: "CANCELLED" });
        return;
      }

      // GET /sign/{token} — render the appropriate UI mode
      if (method === "GET" && /^\/sign\/[^/]+$/.test(path)) {
        respondHtml(res, renderUi(mode, path));
        return;
      }

      // POST /v1/public/signer/{token}/fields  — save field values
      if (method === "POST" && /^\/v1\/public\/signer\/[^/]+\/fields$/.test(path)) {
        await drainBody(req);
        respondJson(res, 200, { ok: true });
        return;
      }

      // POST /v1/public/signer/{token}/sign — commit signature
      if (method === "POST" && /^\/v1\/public\/signer\/[^/]+\/sign$/.test(path)) {
        await drainBody(req);
        if (mode === "structural-violation") {
          res.writeHead(400, { "content-type": "application/json", "access-control-allow-origin": "*" });
          res.end(STRUCTURAL_VIOLATION_BODY);
          return;
        }
        respondJson(res, 200, { ceremonyStatus: "COMPLETED", finalized: true });
        return;
      }

      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    };
    const server: Server = createServer((req, res) => {
      void handler(req, res);
    });
    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolvePromise({
        url: `http://127.0.0.1:${addr.port}`,
        setMode: (m) => {
          mode = m;
        },
        cancelCount: () => cancels,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

function respondJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*" });
  res.end(JSON.stringify(body));
}

function respondHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(html);
}

async function drainBody(req: IncomingMessage): Promise<void> {
  return new Promise((resolveDrain) => {
    req.on("data", () => {});
    req.on("end", () => resolveDrain());
  });
}

function renderUi(mode: EsignFixtureMode, signPath: string): string {
  const token = signPath.split("/")[2]!;

  if (mode === "skeleton-stuck") {
    // Renders the loading skeleton and never updates. The check should
    // detect SKELETON_TEXT_PATTERN and classify as skeleton_loading_ui_not_hidden_after_hydration.
    return `<!doctype html><html><head><title>Sign</title></head>
<body>
  <main>
    <h1>Loading your signing ceremony</h1>
    <p>Loading…</p>
  </main>
</body></html>`;
  }

  // Both "good" and "structural-violation" use the same UI; the difference
  // is what POST /sign returns. The script auto-progresses through each step
  // when the corresponding button is clicked.
  return `<!doctype html><html><head><title>Sign — Verify Probe</title></head>
<body>
  <main id="root">
    <section data-step="landing">
      <h1>Welcome to your signing ceremony</h1>
      <button data-testid="ceremony-start">Get started</button>
    </section>
    <section data-step="disclosure" hidden>
      <label><input type="checkbox" data-testid="consent-checkbox" /> I agree to the consumer disclosure</label>
      <button data-testid="ceremony-continue">Continue</button>
    </section>
    <section data-step="review" hidden>
      <h2>Review your document</h2>
      <button data-testid="ceremony-continue-to-sign">Continue to sign</button>
    </section>
    <section data-step="sign" hidden>
      <label>Type your full legal name<br>
        <input type="text" data-testid="signature-legal-name-input" name="legalName" />
      </label>
      <button data-testid="commit-signature">Sign document</button>
    </section>
    <section data-step="success" hidden>
      <h2 data-testid="ceremony-success">Signed!</h2>
      <p>Your signature has been recorded.</p>
    </section>
  </main>
  <script>
    const TOKEN = ${JSON.stringify(token)};
    const FIELDS_URL = "/v1/public/signer/" + TOKEN + "/fields";
    const SIGN_URL = "/v1/public/signer/" + TOKEN + "/sign";
    const $ = (sel) => document.querySelector(sel);
    const show = (step) => {
      document.querySelectorAll("[data-step]").forEach(s => s.hidden = true);
      $("[data-step='" + step + "']").hidden = false;
    };
    $("[data-testid='ceremony-start']").addEventListener("click", () => show("disclosure"));
    $("[data-testid='ceremony-continue']").addEventListener("click", () => show("review"));
    $("[data-testid='ceremony-continue-to-sign']").addEventListener("click", () => show("sign"));
    $("[data-testid='commit-signature']").addEventListener("click", async () => {
      const name = $("[data-testid='signature-legal-name-input']").value;
      // Save field value FIRST (the contract). Then commit signature.
      const fieldsRes = await fetch(FIELDS_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fieldId: "signer1_signature", value: name }),
      });
      if (!fieldsRes.ok) {
        console.error("/fields failed", fieldsRes.status);
        return;
      }
      const signRes = await fetch(SIGN_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ legalName: name }),
      });
      if (!signRes.ok) {
        // structural-violation mode lands here. Render the error inline.
        const text = await signRes.text();
        document.body.insertAdjacentHTML("beforeend", "<pre data-testid='sign-error'>" + signRes.status + ": " + text + "</pre>");
        return;
      }
      show("success");
    });
  </script>
</body></html>`;
}
