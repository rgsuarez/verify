import type { Page } from "playwright";

import type { Manifest } from "../schemas.js";
import type { Logger } from "../util/logger.js";

export interface ConsentResult {
  attempted: boolean;
  matched: boolean;
  clicked: boolean;
  required_missing: boolean;
}

export async function handleConsent(page: Page, manifest: Manifest, logger: Logger): Promise<ConsentResult> {
  const consent = manifest.consent;
  if (consent === undefined) {
    return { attempted: false, matched: false, clicked: false, required_missing: false };
  }
  const locator = page.locator(consent.selector).first();
  try {
    await locator.waitFor({ state: "visible", timeout: consent.wait_ms });
    await locator.click();
    logger.debug("consent.clicked", { selector: consent.selector });
    return { attempted: true, matched: true, clicked: true, required_missing: false };
  } catch {
    logger.debug("consent.not_matched", { selector: consent.selector });
    return {
      attempted: true,
      matched: false,
      clicked: false,
      required_missing: consent.required,
    };
  }
}
