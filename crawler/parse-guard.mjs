// The unreadable-board rule (R2): a board whose answer cannot be parsed must THROW (the crawl classes it PARSE and the board fails), never
// return an empty list as success. A provider that reads HTML or text checks, before it reads postings, that the answer carries the
// platform's own structure; an answer that has it and lists nothing is a genuine empty board and stays [].
//   requireMarkup(body, /markup of this platform/, 'provider id', 'what the answer should have')
export function requireMarkup(body, pattern, provider, what = 'the platform markup') {
  if (!pattern.test(String(body ?? ''))) throw new Error(`${provider}: unexpected answer (no ${what})`);
}
