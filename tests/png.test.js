import test from "node:test";
import assert from "node:assert/strict";
import { bytesToBase64, firstPngFromEvent, inspectPng } from "../src/services/png.js";

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const name = Buffer.from(type, "ascii");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([name, data])));
  return Buffer.concat([length, name, data, checksum]);
}

// Structural PNG fixture for parser tests only. It contains no fingerprint data and is never sent to SourceAFIS.
function structuralPng(width = 2, height = 3) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 0;
  const data = Buffer.from([0]);
  return Buffer.concat([
    signature,
    chunk("IHDR", header),
    chunk("IDAT", data),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("accepts a PNG structure and reports its bounded dimensions", () => {
  const png = structuralPng();
  assert.deepEqual(inspectPng(new Uint8Array(png)), { width: 2, height: 3, byteLength: png.length });
});

test("selects one valid PNG from one SDK event and ignores invalid sibling samples", () => {
  const png = structuralPng(11, 13);
  const urlSafe = png.toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const result = firstPngFromEvent(JSON.stringify(["not base64!", urlSafe]));
  assert.equal(result.info.width, 11);
  assert.equal(result.info.height, 13);
  assert.equal(result.receivedSamples, 2);
  assert.equal(Buffer.from(result.bytes).toString("hex"), png.toString("hex"));
});

test("rejects bad signatures, corrupt CRCs, excessive dimensions, and malformed events", () => {
  const wrongSignature = structuralPng();
  wrongSignature[0] = 0;
  assert.equal(inspectPng(new Uint8Array(wrongSignature)), null);

  const badCrc = structuralPng();
  badCrc[29] ^= 1;
  assert.equal(inspectPng(new Uint8Array(badCrc)), null);

  assert.equal(inspectPng(new Uint8Array(structuralPng(2400, 2400))), null);
  assert.match(firstPngFromEvent("not JSON").error, /lista PNG/);
  assert.match(firstPngFromEvent(JSON.stringify(["invalid"])).error, /validación PNG/);
});

test("converts in-memory PNG bytes to the standard base64 request representation", () => {
  const bytes = new Uint8Array([0, 1, 127, 255]);
  assert.equal(bytesToBase64(bytes), "AAF//w==");
});
