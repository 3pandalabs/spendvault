// Password-protected PDF writer for tests (PDF Standard Security Handler, V1/R2,
// 40-bit RC4: the oldest scheme every reader supports). Same layout as makePdf:
// Helvetica text runs at absolute positions. Synthetic content only.
import { createHash } from "node:crypto";
import type { Run } from "./makePdf.js";

const PAD = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  let i = 0;
  j = 0;
  for (let k = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();
const padded = (pw: string) => Buffer.concat([Buffer.from(pw, "latin1"), PAD]).subarray(0, 32);
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

export function makeEncryptedPdf(pages: Run[][], userPassword: string, ownerPassword = "owner-test-only"): Buffer {
  const P = -4; // all permissions
  const pBytes = Buffer.alloc(4);
  pBytes.writeInt32LE(P);
  const fileId = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
  const O = rc4(md5(padded(ownerPassword)).subarray(0, 5), padded(userPassword));
  const key = md5(padded(userPassword), O, pBytes, fileId).subarray(0, 5);
  const U = rc4(key, PAD);
  const objKey = (num: number) => md5(key, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, 0, 0])).subarray(0, 10);

  const n = pages.length;
  const encObj = 4 + n * 2;
  const objs: Buffer[] = [];
  objs[1] = Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1");
  objs[2] = Buffer.from(`<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(" ")}] >>`, "latin1");
  objs[3] = Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "latin1");
  pages.forEach((runs, i) => {
    const num = 5 + i * 2;
    const plain = Buffer.from(runs.map((r) => `BT /F1 ${r.size ?? 9} Tf ${r.x} ${r.y} Td (${esc(r.text)}) Tj ET`).join("\n"), "latin1");
    const stream = rc4(objKey(num), plain);
    objs[4 + i * 2] = Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${num} 0 R >>`, "latin1");
    objs[num] = Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream", "latin1")]);
  });
  objs[encObj] = Buffer.from(`<< /Filter /Standard /V 1 /R 2 /O <${O.toString("hex")}> /U <${U.toString("hex")}> /P ${P} >>`, "latin1");

  const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  let len = chunks[0].length;
  const offsets: number[] = [];
  for (let i = 1; i < objs.length; i++) {
    offsets[i] = len;
    const c = Buffer.concat([Buffer.from(`${i} 0 obj\n`, "latin1"), objs[i], Buffer.from("\nendobj\n", "latin1")]);
    chunks.push(c);
    len += c.length;
  }
  let tail = `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objs.length; i++) tail += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  const id = fileId.toString("hex");
  tail += `trailer\n<< /Size ${objs.length} /Root 1 0 R /Encrypt ${encObj} 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${len}\n%%EOF\n`;
  chunks.push(Buffer.from(tail, "latin1"));
  return Buffer.concat(chunks);
}

/** The SBI Card style statement table as runs (synthetic), for the password tests. */
export function sbiCardRuns(): Run[][] {
  const rows: Array<[string, string, string]> = [
    ["18 Oct 26", "PAYMENT RECEIVED 000000000001", "4,500.00 C"],
    ["20 Oct 26", "BIG BAZAAR MUMBAI IN", "2,150.00 D"],
    ["25 Oct 26", "IRCTC WWW IRCTC CO IN NEW DELHI", "1,830.00 D"],
  ];
  const runs: Run[] = [
    { x: 40, y: 750, text: "SBI Card Statement", size: 12 },
    { x: 40, y: 730, text: "Credit Card Number XXXX XXXX XXXX 9012" },
    { x: 40, y: 700, text: "Date" },
    { x: 130, y: 700, text: "Transaction Details" },
    { x: 450, y: 700, text: "Amount" },
  ];
  rows.forEach(([d, desc, amt], i) => {
    const y = 680 - i * 16;
    runs.push({ x: 40, y, text: d }, { x: 130, y, text: desc }, { x: 450, y, text: amt });
  });
  return [runs];
}
