const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_BYTES = 524288;
const MAX_PIXELS = 2_000_000;

function decodeBase64Url(sample) {
  if (typeof sample !== "string" || sample.length === 0 || !/^[A-Za-z0-9_-]+={0,2}$/.test(sample)) return null;
  try {
    const normalized = sample.replace(/=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
    const binary = globalThis.atob(padded);
    if (!binary.length || binary.length > MAX_BYTES) return null;
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function crc32(bytes, start, end) {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc ^= bytes[index];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function inspectPng(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 33 || bytes.length > MAX_BYTES) return null;
  if (!PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) return null;
  let offset = 8;
  let sawHeader = false;
  let sawData = false;
  let width = 0;
  let height = 0;
  while (offset + 12 <= bytes.length) {
    const length = bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
    const type = String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
    if (length > bytes.length - offset - 12) return null;
    const crcOffset = offset + 8 + length;
    const expectedCrc = bytes[crcOffset] * 0x1000000 + (bytes[crcOffset + 1] << 16) +
      (bytes[crcOffset + 2] << 8) + bytes[crcOffset + 3];
    if (crc32(bytes, offset + 4, crcOffset) !== expectedCrc) return null;
    if (!sawHeader) {
      width = bytes[offset + 8] * 0x1000000 + (bytes[offset + 9] << 16) + (bytes[offset + 10] << 8) + bytes[offset + 11];
      height = bytes[offset + 12] * 0x1000000 + (bytes[offset + 13] << 16) + (bytes[offset + 14] << 8) + bytes[offset + 15];
      if (type !== "IHDR" || length !== 13 || !width || !height ||
          width > 2400 || height > 2400 || width * height > MAX_PIXELS) return null;
      sawHeader = true;
    }
    if (type === "IDAT") sawData = true;
    offset += length + 12;
    if (type === "IEND") {
      if (length !== 0 || !sawHeader || !sawData || offset !== bytes.length) return null;
      return { width, height, byteLength: bytes.length };
    }
  }
  return null;
}

export function firstPngFromEvent(payload) {
  let samples;
  try { samples = JSON.parse(payload); } catch { return { error: "La respuesta del SDK no contiene una lista PNG válida." }; }
  if (!Array.isArray(samples) || samples.length > 16) return { error: "El SDK devolvió una lista de muestras inválida." };
  for (const value of samples) {
    const bytes = decodeBase64Url(value);
    const info = bytes && inspectPng(bytes);
    if (info) return { bytes, info, receivedSamples: samples.length };
  }
  return { error: "La captura no pasó la validación PNG. Retira y vuelve a colocar el dedo." };
}

export function bytesToBase64(bytes) {
  const chunks = [];
  const chunkSize = 8192;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
    chunks.push(String.fromCharCode(...chunk));
  }
  return globalThis.btoa(chunks.join(""));
}
