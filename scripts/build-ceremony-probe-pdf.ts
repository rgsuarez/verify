// v0.15.0 — one-time generator for src/fixtures/ceremony-probe.pdf.
//
// Run: npx tsx scripts/build-ceremony-probe-pdf.ts
// Or:  npx ts-node scripts/build-ceremony-probe-pdf.ts
//
// Output is committed. pdf-lib is a devDep — runtime never imports it.
// Regenerate only when changing the document layout (rare).

import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

const HERE = resolve(fileURLToPath(import.meta.url), "..");
const OUT_PATH = resolve(HERE, "..", "src", "fixtures", "ceremony-probe.pdf");

async function main(): Promise<void> {
  const pdf = await PDFDocument.create();
  pdf.setTitle("Verify Ceremony Probe — DO NOT USE FOR PRODUCTION SIGNING");
  pdf.setAuthor("verify (https://github.com/rgsuarez/verify)");
  pdf.setSubject("Synthetic two-signer probe document for the signing-ceremony-happy-path check");
  pdf.setProducer("verify");

  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdf.embedFont(StandardFonts.HelveticaBold);

  // Page 1 — Signer 1 box
  {
    const page = pdf.addPage([612, 792]); // US Letter
    page.drawText("VERIFY CEREMONY PROBE", { x: 50, y: 740, size: 18, font: fontBold, color: rgb(0, 0, 0) });
    page.drawText("This is a synthetic document used by the verify portfolio QA runner.", {
      x: 50,
      y: 715,
      size: 11,
      font,
      color: rgb(0.3, 0.3, 0.3),
    });
    page.drawText("It carries no legal weight. Two-signer e-sign workflow probe.", {
      x: 50,
      y: 700,
      size: 11,
      font,
      color: rgb(0.3, 0.3, 0.3),
    });
    page.drawText("Page 1 — Signer 1", { x: 50, y: 660, size: 14, font: fontBold });
    page.drawText("Signature box for Signer 1:", { x: 50, y: 200, size: 11, font });
    page.drawRectangle({
      x: 50,
      y: 130,
      width: 240,
      height: 60,
      borderColor: rgb(0.4, 0.4, 0.4),
      borderWidth: 1,
    });
    page.drawText("[ signer1_signature anchor ]", {
      x: 60,
      y: 155,
      size: 9,
      font,
      color: rgb(0.6, 0.6, 0.6),
    });
  }

  // Page 2 — Signer 2 box
  {
    const page = pdf.addPage([612, 792]);
    page.drawText("VERIFY CEREMONY PROBE — Page 2", { x: 50, y: 740, size: 18, font: fontBold });
    page.drawText("Page 2 — Signer 2", { x: 50, y: 660, size: 14, font: fontBold });
    page.drawText("Signature box for Signer 2:", { x: 50, y: 200, size: 11, font });
    page.drawRectangle({
      x: 50,
      y: 130,
      width: 240,
      height: 60,
      borderColor: rgb(0.4, 0.4, 0.4),
      borderWidth: 1,
    });
    page.drawText("[ signer2_signature anchor ]", {
      x: 60,
      y: 155,
      size: 9,
      font,
      color: rgb(0.6, 0.6, 0.6),
    });
  }

  const bytes = await pdf.save();
  await writeFile(OUT_PATH, bytes);
  console.log(`wrote ${bytes.length} bytes → ${OUT_PATH}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
