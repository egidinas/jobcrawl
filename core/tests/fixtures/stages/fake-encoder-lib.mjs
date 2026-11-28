// A deterministic fake encoder for the embed tests (row 2B.2): a bag-of-words hash embedding, so texts that share words have a higher
// cosine than texts that do not. No model, no randomness: same text -> same vector.
export function fakeVector(text, dim = 64) {
  const v = new Float32Array(dim);
  for (const w of String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) { h ^= w.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    v[h % dim] += (h & 0x10000) ? 1 : -1;
    v[(h >>> 7) % dim] += 0.5;
  }
  if (!v.some((x) => x)) v[0] = 1;
  return v;
}
