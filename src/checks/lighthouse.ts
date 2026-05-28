import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult, matchSuppression } from "./types.js";

export const lighthouse: Check = {
  id: "lighthouse",
  tier: "P2",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const perf = manifest.performance;
    if (perf === undefined) {
      return emptyResult(lighthouse.id, "SKIP", [], Math.round(performance.now() - start));
    }
    if (viewport !== "desktop") {
      return emptyResult(lighthouse.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const url = ctx.page.url();
    const tmpDir = await mkdtemp(join(tmpdir(), "verify-lh-"));
    const outPath = join(tmpDir, "lh.json");

    try {
      await runLighthouseCli(url, outPath);
      const raw = JSON.parse(await readFile(outPath, "utf8")) as LighthouseJson;
      const issues: Issue[] = [];
      const details: Record<string, number> = {};
      let suppressedCount = 0;

      const lcp = raw.audits?.["largest-contentful-paint"]?.numericValue;
      const cls = raw.audits?.["cumulative-layout-shift"]?.numericValue;
      const tbt = raw.audits?.["total-blocking-time"]?.numericValue;
      const perfScore = (raw.categories?.performance?.score ?? 0) * 100;
      const a11yScore = (raw.categories?.accessibility?.score ?? 0) * 100;
      const seoScore = (raw.categories?.seo?.score ?? 0) * 100;

      if (lcp !== undefined) details["lcp_ms"] = lcp;
      if (cls !== undefined) details["cls"] = cls;
      if (tbt !== undefined) details["tbt_ms"] = tbt;
      details["performance_score"] = perfScore;
      details["a11y_score"] = a11yScore;
      details["seo_score"] = seoScore;

      const pushIfNotSuppressed = (message: string): void => {
        const sup = matchSuppression(manifest, lighthouse.id, route, viewport, message);
        if (sup.matched) {
          suppressedCount += 1;
          return;
        }
        issues.push({ route, viewport, message, severity: "error" });
      };

      if (perf.lcp_ms !== undefined && lcp !== undefined && lcp > perf.lcp_ms) {
        pushIfNotSuppressed(`LCP ${Math.round(lcp)}ms exceeds budget ${perf.lcp_ms}ms`);
      }
      if (perf.cls !== undefined && cls !== undefined && cls > perf.cls) {
        pushIfNotSuppressed(`CLS ${cls.toFixed(3)} exceeds budget ${perf.cls}`);
      }
      if (perf.tbt_ms !== undefined && tbt !== undefined && tbt > perf.tbt_ms) {
        pushIfNotSuppressed(`TBT ${Math.round(tbt)}ms exceeds budget ${perf.tbt_ms}ms`);
      }
      if (perf.performance_score !== undefined && perfScore < perf.performance_score) {
        pushIfNotSuppressed(`performance score ${Math.round(perfScore)} below budget ${perf.performance_score}`);
      }
      if (perf.a11y_score !== undefined && a11yScore < perf.a11y_score) {
        pushIfNotSuppressed(`accessibility score ${Math.round(a11yScore)} below budget ${perf.a11y_score}`);
      }
      if (perf.seo_score !== undefined && seoScore < perf.seo_score) {
        pushIfNotSuppressed(`SEO score ${Math.round(seoScore)} below budget ${perf.seo_score}`);
      }

      const duration = Math.round(performance.now() - start);
      const result = emptyResult(lighthouse.id, issues.length === 0 ? "PASS" : "FAIL", issues, duration);
      result.details = details;
      if (suppressedCount > 0) {
        result.suppressed_issue_count = suppressedCount;
      }
      return result;
    } catch (e: unknown) {
      const duration = Math.round(performance.now() - start);
      return emptyResult(
        lighthouse.id,
        "SKIP",
        [
          {
            route,
            viewport,
            message: `lighthouse unavailable: ${e instanceof Error ? e.message : String(e)}`,
            severity: "warning",
          },
        ],
        duration,
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  },
};

async function runLighthouseCli(url: string, outPath: string): Promise<void> {
  const args = [
    url,
    "--output=json",
    `--output-path=${outPath}`,
    "--chrome-flags=--headless=new --no-sandbox",
    "--quiet",
    "--only-categories=performance,accessibility,seo",
  ];
  await new Promise<void>((resolve, reject) => {
    const child = spawn("lighthouse", args, { stdio: "ignore" });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`lighthouse exited ${code}`));
    });
  });
}

interface LighthouseJson {
  audits?: Record<string, { numericValue?: number }>;
  categories?: {
    performance?: { score?: number };
    accessibility?: { score?: number };
    seo?: { score?: number };
  };
}
