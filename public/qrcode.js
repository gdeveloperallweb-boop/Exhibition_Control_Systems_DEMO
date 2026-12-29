// ============================================================================
// Pure Vanilla JS Offline QR Code SVG Generator (ISO/IEC 18004, ECC Level M)
// ใช้ได้ทั้งฝั่ง Node.js Server และฝั่ง Browser บน GitHub Pages แบบ Offline 100%
// ============================================================================

const VERSION_TABLE_M = [
  null,
  [1, 26, 10, 1, 16, 0, 0, []],
  [2, 44, 16, 1, 28, 0, 0, [6, 18]],
  [3, 70, 26, 1, 44, 0, 0, [6, 22]],
  [4, 100, 18, 2, 32, 0, 0, [6, 26]],
  [5, 134, 24, 2, 43, 0, 0, [6, 30]],
  [6, 172, 16, 4, 27, 0, 0, [6, 34]],
  [7, 196, 18, 4, 31, 0, 0, [6, 22, 38]],
  [8, 242, 22, 2, 38, 2, 39, [6, 24, 42]]
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(dataBytes, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (const byte of dataBytes) {
    const factor = byte ^ rem[0];
    for (let i = 0; i < ecLen - 1; i++) {
      rem[i] = rem[i + 1] ^ gfMul(gen[i + 1], factor);
    }
    rem[ecLen - 1] = gfMul(gen[ecLen], factor);
  }
  return rem;
}

function pickVersion(byteLen) {
  for (let v = 1; v <= 8; v++) {
    const info = VERSION_TABLE_M[v];
    const totalData = info[3] * info[4] + info[5] * info[6];
    if (byteLen + 2 <= totalData) return info;
  }
  throw new Error('ข้อความสำหรับสร้าง QR Code ยาวเกินกำหนด');
}

function buildCodewords(utf8Bytes, info) {
  const [, totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] = info;
  const totalData = g1Blocks * g1Data + g2Blocks * g2Data;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  pushBits(0b0100, 4);
  pushBits(utf8Bytes.length, 8);
  for (const b of utf8Bytes) pushBits(b, 8);

  const maxBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    dataCodewords.push(b);
  }
  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (dataCodewords.length < totalData) {
    dataCodewords.push(pads[padIdx % 2]);
    padIdx++;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1Blocks; i++) {
    const blk = dataCodewords.slice(offset, offset + g1Data);
    offset += g1Data;
    dataBlocks.push(blk);
    ecBlocks.push(Array.from(rsComputeRemainder(blk, ecPerBlock)));
  }
  for (let i = 0; i < g2Blocks; i++) {
    const blk = dataCodewords.slice(offset, offset + g2Data);
    offset += g2Data;
    dataBlocks.push(blk);
    ecBlocks.push(Array.from(rsComputeRemainder(blk, ecPerBlock)));
  }

  const finalBytes = [];
  const maxDataLen = Math.max(g1Data, g2Data);
  for (let i = 0; i < maxDataLen; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) finalBytes.push(blk[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const blk of ecBlocks) {
      finalBytes.push(blk[i]);
    }
  }
  if (finalBytes.length !== totalCodewords) {
    throw new Error('QR codeword interleave mismatch');
  }
  return finalBytes;
}

function formatBitsM(maskPattern) {
  const data = (0b00 << 3) | maskPattern;
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function versionBits(ver) {
  let rem = ver << 12;
  const poly = 0b1111100100101;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (ver << 12) | rem;
}

function createMatrix(ver, alignCenters, codewords, maskPattern) {
  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(top + dr, left + dc, inOuter && (onBorder || inInner));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  for (const r of alignCenters) {
    for (const c of alignCenters) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFunc(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  setFunc(size - 8, 8, true);

  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunc[8][i]) setFunc(8, i, false);
      if (!isFunc[i][8]) setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
  }

  if (ver >= 7) {
    const vBits = versionBits(ver);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  const bitStream = [];
  for (const b of codewords) {
    for (let i = 7; i >= 0; i--) bitStream.push((b >>> i) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          let dark = bitIdx < bitStream.length ? bitStream[bitIdx++] === 1 : false;
          const mask =
            maskPattern === 0 ? (r + c) % 2 === 0 :
            maskPattern === 1 ? r % 2 === 0 :
            maskPattern === 2 ? c % 3 === 0 :
            maskPattern === 3 ? (r + c) % 3 === 0 :
            maskPattern === 4 ? (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0 :
            maskPattern === 5 ? ((r * c) % 2) + ((r * c) % 3) === 0 :
            maskPattern === 6 ? (((r * c) % 2) + ((r * c) % 3)) % 2 === 0 :
            (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
          if (mask) dark = !dark;
          modules[r][c] = dark ? 1 : 0;
        }
      }
    }
    upward = !upward;
  }

  const fBits = formatBitsM(maskPattern);
  for (let i = 0; i <= 5; i++) setFunc(8, i, ((fBits >>> (14 - i)) & 1) === 1);
  setFunc(8, 7, ((fBits >>> 8) & 1) === 1);
  setFunc(8, 8, ((fBits >>> 7) & 1) === 1);
  setFunc(7, 8, ((fBits >>> 6) & 1) === 1);
  for (let i = 9; i < 15; i++) setFunc(14 - i, 8, ((fBits >>> (14 - i)) & 1) === 1);
  for (let i = 0; i < 7; i++) setFunc(size - 1 - i, 8, ((fBits >>> (14 - i)) & 1) === 1);
  for (let i = 7; i < 15; i++) setFunc(8, size - 15 + i, ((fBits >>> (14 - i)) & 1) === 1);

  return modules;
}

function penaltyScore(modules) {
  const n = modules.length;
  let score = 0;
  for (let r = 0; r < n; r++) {
    let runColor = modules[r][0], runLen = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = modules[0][c], runLen = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === runColor) runLen++;
      else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) score += 3;
    }
  }
  return score;
}

export function generateQrSvg(text, margin = 3) {
  const utf8Bytes = new TextEncoder().encode(String(text || ''));
  const info = pickVersion(utf8Bytes.length);
  const ver = info[0];
  const alignCenters = info[7];
  const codewords = buildCodewords(utf8Bytes, info);

  let bestModules = null;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const mat = createMatrix(ver, alignCenters, codewords, mask);
    const p = penaltyScore(mat);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestModules = mat;
    }
  }

  const size = bestModules.length;
  const viewSize = size + margin * 2;
  const pathParts = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (bestModules[r][c]) {
        pathParts.push(`M${c + margin},${r + margin}h1v1h-1z`);
      }
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewSize} ${viewSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
    `<rect width="${viewSize}" height="${viewSize}" fill="#ffffff"/>` +
    `<path d="${pathParts.join('')}" fill="#0f172a"/>` +
    `</svg>`
  );
}
