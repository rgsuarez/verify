import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

import type { Issue } from "../schemas.js";
import type { Check } from "./types.js";
import { emptyResult } from "./types.js";
import { exists } from "../runner/evidence.js";

export const visualRegression: Check = {
  id: "visual-regression",
  tier: "P2",
  async run(ctx, manifest, route, viewport) {
    const start = performance.now();
    const cfg = manifest.visual_regression;
    if (cfg === undefined || cfg.enabled === false) {
      return emptyResult(visualRegression.id, "SKIP", [], Math.round(performance.now() - start));
    }

    const baselineDir = cfg.baseline_dir ?? ".verify/baselines";
    const consumerRoot = process.cwd();
    const fname = `${safeFname(route)}-${viewport}.png`;
    const baselinePath = resolve(consumerRoot, baselineDir, fname);
    const currentPath = resolve(ctx.evidenceDir, "screenshots", fname);

    await mkdir(dirname(currentPath), { recursive: true });
    const current = await ctx.page.screenshot({ fullPage: true, animations: "disabled" });
    await writeFile(currentPath, current);

    const updateMode = process.env["VERIFY_BASELINE_UPDATE"] === "1";

    if (!(await exists(baselinePath))) {
      if (updateMode) {
        await mkdir(dirname(baselinePath), { recursive: true });
        await writeFile(baselinePath, current);
        return emptyResult(visualRegression.id, "PASS", [], Math.round(performance.now() - start));
      }
      const result = emptyResult(
        visualRegression.id,
        "SKIP",
        [
          {
            route,
            viewport,
            message: `baseline missing at ${baselinePath} — rerun with VERIFY_BASELINE_UPDATE=1 to capture`,
            severity: "warning",
          },
        ],
        Math.round(performance.now() - start),
      );
      result.evidence = { current: currentPath };
      return result;
    }

    const baseline = await readFile(baselinePath);
    const currentHash = sha256(current);
    const baselineHash = sha256(baseline);

    if (currentHash === baselineHash) {
      return emptyResult(visualRegression.id, "PASS", [], Math.round(performance.now() - start));
    }

    if (updateMode) {
      await writeFile(baselinePath, current);
      return emptyResult(visualRegression.id, "PASS", [], Math.round(performance.now() - start));
    }

    const issues: Issue[] = [
      {
        route,
        viewport,
        message: `visual regression: hash ${currentHash.slice(0, 8)} ≠ baseline ${baselineHash.slice(0, 8)}`,
        location: baselinePath,
        severity: "error",
      },
    ];
    const result = emptyResult(visualRegression.id, "FAIL", issues, Math.round(performance.now() - start));
    result.evidence = { current: currentPath, baseline: baselinePath };
    return result;
  },
};

function safeFname(route: string): string {
  return (route === "/" ? "root" : route.replace(/^\//, "")).replace(/[^\w-]/g, "_");
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}
