import { describe, expect, it } from "vitest";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { buildOoxml } from "../test/ooxml-fixtures";
import { detectType } from "./detect";

function buf(bytes: number[], padTo = 0): ArrayBuffer {
  const view = new Uint8Array(Math.max(bytes.length, padTo));
  view.set(bytes);
  return view.buffer;
}

function ooxmlBuf(kind: "docx" | "xlsx" | "pptx" = "docx"): ArrayBuffer {
  return buildOoxml(kind).slice().buffer;
}

describe("detectType", () => {
  it("detects PNG as image", () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    expect(detectType("photo.png", buf(png))).toEqual({ family: "image", format: "png" });
  });

  it("detects JPEG even with a wrong extension (magic bytes win)", () => {
    expect(detectType("photo.png", buf([0xff, 0xd8, 0xff, 0xe0]))).toEqual({
      family: "image",
      format: "jpeg",
    });
  });

  it("detects WebP via the RIFF/WEBP container", () => {
    const riffWebp = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
    expect(detectType("img.webp", buf(riffWebp))).toEqual({ family: "image", format: "webp" });
  });

  it("detects AVIF via ftypavif at offset 4", () => {
    const avif = [0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66];
    expect(detectType("img.avif", buf(avif))).toEqual({ family: "image", format: "avif" });
  });

  it("recognizes still AVIF with an extended file type box", () => {
    const data = new TextEncoder().encode("0000ftyp00000000avif0000");
    const view = new DataView(data.buffer);
    view.setUint32(0, 1);
    view.setBigUint64(8, BigInt(data.length));
    expect(detectType("photo.bin", data.buffer)).toEqual({ family: "image", format: "avif" });
  });

  it("detects PDF", () => {
    expect(detectType("doc.pdf", buf([0x25, 0x50, 0x44, 0x46, 0x2d]))).toEqual({
      family: "pdf",
      format: "pdf",
    });
  });

  it("detects Office zip containers via [Content_Types].xml, subtyped by extension", () => {
    expect(detectType("report.docx", ooxmlBuf())).toEqual({ family: "office", format: "docx" });
    expect(detectType("sheet.xlsx", ooxmlBuf("xlsx"))).toEqual({
      family: "office",
      format: "xlsx",
    });
    expect(detectType("deck.pptx", ooxmlBuf("pptx"))).toEqual({ family: "office", format: "pptx" });
  });

  it("recognizes custom main parts declared by the root Office relationship", () => {
    for (const [kind, path, rels] of [
      ["docx", "word/document.xml", "word/_rels/document.xml.rels"],
      ["xlsx", "xl/workbook.xml", "xl/_rels/workbook.xml.rels"],
      ["pptx", "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"],
    ] as const) {
      const parts = new Map<string, Uint8Array>();
      const renamed = path.replace(/[^/]+$/, "main.xml");
      for (const [name, data] of Object.entries(unzipSync(buildOoxml(kind)))) {
        if (name === path || name === rels) {
          parts.set(name === path ? renamed : rels.replace(/[^/]+$/, "main.xml.rels"), data);
        } else if (name === "_rels/.rels" || name === "[Content_Types].xml") {
          parts.set(name, strToU8(strFromU8(data).replace(path, renamed)));
        } else {
          parts.set(name, data);
        }
      }
      const detect = () => detectType("file." + kind, zipSync(Object.fromEntries(parts)).buffer);
      expect(detect()).toEqual({ family: "office", format: kind });
      const root = strFromU8(parts.get("_rels/.rels") ?? new Uint8Array());
      parts.set("_rels/.rels", Buffer.from("\uFEFF" + root.replace("UTF-8", "UTF-16"), "utf16le"));
      expect(detect()).toEqual({ family: "office", format: kind });
      parts.delete(renamed);
      expect(detect()).toBeNull();
    }
  });

  it("matches an encoded uppercase letter in the Office main part target", () => {
    const parts = new Map<string, Uint8Array>();
    for (const [name, data] of Object.entries(unzipSync(buildOoxml("docx")))) {
      if (name === "_rels/.rels" || name === "[Content_Types].xml") {
        const part = name === "_rels/.rels" ? "%44ocument.xml" : "Document.xml";
        parts.set(name, strToU8(strFromU8(data).replace("document.xml", part)));
      } else {
        parts.set(name.replace("document.xml", "Document.xml"), data);
      }
    }
    const data = zipSync(Object.fromEntries(parts));
    expect(detectType("report.docx", data.buffer)).toEqual({ family: "office", format: "docx" });
  });

  it("recognizes Office parts after a large first ZIP entry", () => {
    const data = zipSync(
      {
        "word/media/photo.jpg": new Uint8Array(8192),
        "[Content_Types].xml": strToU8("<Types/>"),
        "word/document.xml": strToU8("<document/>"),
      },
      { level: 0 },
    );
    expect(detectType("report.docx", data.buffer)).toEqual({ family: "office", format: "docx" });
  });

  it("ignores a content types marker in a ZIP payload", () => {
    const data = zipSync({ "note.txt": strToU8("[Content_Types].xml") }, { level: 0 });
    expect(detectType("report.docx", data.buffer)).toBeNull();
  });

  it("labels an OOXML zip with an unknown extension as generic ooxml", () => {
    expect(detectType("mystery.bin", ooxmlBuf())).toEqual({ family: "office", format: "ooxml" });
  });

  it("returns null for a plain zip that is not an Office file", () => {
    const plainZip = [0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0x68, 0x69];
    expect(detectType("archive.zip", buf(plainZip))).toBeNull();
  });

  it("returns null for unknown content", () => {
    expect(detectType("mystery.bin", buf([0x00, 0x01, 0x02]))).toBeNull();
  });
});
