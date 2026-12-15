import { unzipSync } from "fflate";
import { officeDocumentTarget } from "../engines/office/ooxml";
import { hasAvifBrand } from "./animation";
import type { CompressionFamily } from "./types";

export interface DetectedType {
  family: CompressionFamily;
  /** Concrete input format inside the family (e.g. "png", "pdf", "docx"). */
  format: string;
}

// Magic-byte signatures checked against the first bytes of the file. Extension
// alone is never trusted: a renamed .docx stays a zip container, and a .png
// with jpeg bytes is a jpeg.
const IMAGE_SIGNATURES: Array<{ format: string; bytes: number[]; offset: number }> = [
  { format: "png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], offset: 0 },
  { format: "jpeg", bytes: [0xff, 0xd8, 0xff], offset: 0 },
];

const ZIP_LOCAL_HEADER = [0x50, 0x4b, 0x03, 0x04]; // "PK\x03\x04"
const RIFF = [0x52, 0x49, 0x46, 0x46]; // "RIFF" (webp container)
const WEBP = [0x57, 0x45, 0x42, 0x50]; // "WEBP" at offset 8
const PDF = [0x25, 0x50, 0x44, 0x46]; // "%PDF"
const OFFICE_PARTS: Record<string, string> = {
  "word/document.xml": "docx",
  "xl/workbook.xml": "xlsx",
  "ppt/presentation.xml": "pptx",
};

function matchesAt(view: Uint8Array, bytes: number[], offset: number): boolean {
  if (view.length < offset + bytes.length) return false;
  return bytes.every((b, i) => view[offset + i] === b);
}

function officeType(view: Uint8Array, ext: string): DetectedType | null {
  const names = new Set<string>();
  try {
    // Visit the central directory and inflate only the root relationships.
    const metadata = unzipSync(view, {
      filter: ({ name }) => {
        names.add(name.toLowerCase());
        return name.toLowerCase() === "_rels/.rels";
      },
    });
    if (!names.has("[content_types].xml")) return null;
    const root = Object.values(metadata)[0];
    if (root !== undefined) {
      const encoding = matchesAt(root, [0xff, 0xfe], 0)
        ? "utf-16le"
        : matchesAt(root, [0xfe, 0xff], 0)
          ? "utf-16be"
          : "utf-8";
      const target = officeDocumentTarget(new TextDecoder(encoding).decode(root));
      if (!target) return null;
      const decoded = decodeURIComponent(target).toLowerCase();
      if (!names.has(target.toLowerCase()) && !names.has(decoded)) return null;
      const format = OFFICE_PARTS[decoded] ?? ext;
      return {
        family: "office",
        format: format === ext && Object.values(OFFICE_PARTS).includes(ext) ? ext : "ooxml",
      };
    }
  } catch {
    return null;
  }
  // Keep recognizing conventional packages that omit the root relationships.
  for (const [part, format] of Object.entries(OFFICE_PARTS)) {
    if (names.has(part)) return { family: "office", format: ext === format ? format : "ooxml" };
  }
  return null;
}

function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot === -1 ? "" : fileName.slice(dot + 1).toLowerCase();
}

/**
 * Detects the family + concrete format from magic bytes, disambiguating OOXML
 * zip containers (docx/xlsx/pptx) by the presence of "[Content_Types].xml" plus
 * the file extension. Returns null for anything the compressor does not handle.
 */
export function detectType(fileName: string, data: ArrayBuffer): DetectedType | null {
  const view = new Uint8Array(data);
  const ext = extensionOf(fileName);

  if (matchesAt(view, RIFF, 0) && matchesAt(view, WEBP, 8)) {
    return { family: "image", format: "webp" };
  }
  if (hasAvifBrand(view, "avif")) {
    return { family: "image", format: "avif" };
  }
  for (const sig of IMAGE_SIGNATURES) {
    if (matchesAt(view, sig.bytes, sig.offset)) {
      return { family: "image", format: sig.format };
    }
  }
  if (matchesAt(view, PDF, 0)) {
    return { family: "pdf", format: "pdf" };
  }
  if (matchesAt(view, ZIP_LOCAL_HEADER, 0)) {
    return officeType(view, ext);
  }
  return null;
}
