import { PDFDocument, StandardFonts } from 'pdf-lib';

/** Builds a single-page PDF with the given text lines (no lines → a text-less "scanned" page). */
export async function makePdf(lines: string[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  lines.forEach((l, i) => page.drawText(l, { x: 40, y: 750 - i * 16, size: 10, font }));
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
