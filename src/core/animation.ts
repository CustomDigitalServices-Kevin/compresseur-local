// Walk container boundaries so compressed pixels cannot masquerade as frame markers.
function gifHasMultipleFrames(data: Uint8Array): boolean {
  const paletteSize = (flags: number) => (flags & 128 ? 3 << ((flags & 7) + 1) : 0);
  let offset = 13 + paletteSize(data[10] ?? 0);
  let images = 0;
  while (offset < data.length) {
    const block = data[offset++];
    if (block === 0x2c) {
      if (offset + 9 > data.length) return false;
      if (++images > 1) return true;
      // Image descriptor, optional local palette and LZW minimum code size.
      offset += 10 + paletteSize(data[offset + 8] ?? 0);
    } else if (block === 0x21) {
      offset++; // Extension label.
    } else {
      return false;
    }
    while (offset < data.length) {
      const length = data[offset++] ?? 0;
      if (length === 0) break;
      offset += length;
    }
  }
  return false;
}

/** ISO file type boxes may store a 64-bit size before the major brand. */
export function hasAvifBrand(data: Uint8Array, brand: "avif" | "avis"): boolean {
  if (data.length < 12) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(4) !== 0x66747970) return false; // ftyp
  const size = view.getUint32(0);
  if (size === 1 && data.length < 20) return false;
  const major = size === 1 ? 16 : 8;
  const declared = size === 1 ? Number(view.getBigUint64(8)) : size;
  const end = Math.min(declared || data.length, data.length);
  const code = brand === "avis" ? 0x61766973 : 0x61766966;
  if (major + 4 <= end && view.getUint32(major) === code) return true;
  // Skip the minor version before scanning compatible brands.
  for (let pos = major + 8; pos + 4 <= end; pos += 4) {
    if (view.getUint32(pos) === code) return true;
  }
  return false;
}

export function isAnimatedImage(data: Uint8Array): boolean {
  if (data.length < 12) return false;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const tag = (offset: number) => String.fromCharCode(...data.subarray(offset, offset + 4));
  const header = tag(0);
  if (header === "GIF8") return gifHasMultipleFrames(data);
  if (header === "RIFF" && tag(8) === "WEBP") {
    for (let pos = 12; pos + 8 <= data.length;) {
      if (tag(pos) === "ANMF") return true;
      const size = view.getUint32(pos + 4, true);
      pos += 8 + size + (size & 1);
    }
  } else if (header === "\x89PNG") {
    for (let pos = 8; pos + 8 <= data.length; pos += 12 + view.getUint32(pos)) {
      const type = tag(pos + 4);
      if (type === "acTL") return true;
      if (type === "IDAT" || type === "IEND") break;
    }
  } else if (tag(4) === "ftyp") {
    return hasAvifBrand(data, "avis");
  }
  return false;
}
