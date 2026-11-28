// Reference stage `title_norm` (row 2B.1): a deterministic title normalisation, to prove the stage contract. Unicode NFKC, gender and
// diversity tags such as "(m/w/d)", "(all genders)", "(f/m/x)" removed (flagged), whitespace collapsed; `key` is the lowercased form
// without punctuation, for grouping. Pure and zero-dependency.
const TAG = /\s*[([]\s*(?:[mwfdxi]\s*[/|,]\s*){1,3}[mwfdxi]\s*[)\]]|\s*[([]\s*(?:all|alle)\s+gender[s]?\s*[)\]]|\s*[([]\s*gn?\s*\*?\s*[)\]]/gi;

export function normTitle(title) {
  const t0 = String(title ?? '').normalize('NFKC');
  const tagged = TAG.test(t0);
  TAG.lastIndex = 0;
  const title_ = t0.replace(TAG, ' ').replace(/\s+/g, ' ').replace(/\s+([,;:])/g, '$1').replace(/[\s,;:–—-]+$/u, '').trim();
  const key = title_.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return { title: title_, key, gender_tag: tagged };
}

export default {
  id: 'title_norm',
  version: '1',
  description: 'title normalisation: NFKC, gender tags removed and flagged, whitespace; key for grouping',
  inputs: ['title'],
  basis: 'derived',
  textOutput: false,   // a title is metadata, kept by retention like the posting's own title
  output: { type: 'object', required: ['title', 'key', 'gender_tag'], properties: { title: { type: 'string' }, key: { type: 'string' }, gender_tag: { type: 'boolean' } } },
  timeoutMs: 10000,
  batch: 500,
  run(items) { return items.map((it) => ({ v: normTitle(it.input.title) })); },
};
