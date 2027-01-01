// The unreadable-board rule (R2): a board whose answer cannot be parsed must THROW (the crawl classes it PARSE and the board fails), never
// return an empty list as success. A provider that reads HTML or text checks, before it reads postings, that the answer carries the
// platform's own structure; an answer that has it and lists nothing is a genuine empty board and stays [].
//   requireMarkup(body, /markup of this platform/, 'provider id', 'what the answer should have')
export function requireMarkup(body, pattern, provider, what = 'the platform markup') {
  if (!pattern.test(String(body ?? ''))) throw new Error(`${provider}: unexpected answer (no ${what})`);
}

// A stored description must be the posting itself. Two ways a board hands back something else (career.diehl.com, 31 Dec 2026:
// every posting link redirected to the job board, and its filter lists and other openings were stored as the ad and read as
// that employer's requirements):

/** The request was redirected to an address that no longer carries the posting's number: that answer is another page. */
export function lostPosting(asked, answered) {
  const ids = String(asked ?? '').replace(/^https?:\/\/[^/]+/, '').match(/\d{5,}/g);
  return !!ids && !!answered && !ids.some((id) => String(answered).includes(id));
}

// A list of the employer's other openings as teasers (title, date, field, place, "-", company) with no ad before it
// (career.diehl.com, Jan 2027: 109 stored pages were only this, and the teasers were read as the role's requirements).
const DATE_LINE = /^(\d{2}\.\d{2}\.\d{4}|\d{4}-\d{2}-\d{2})$/;
export function isTeaserList(text) {
  const page = String(text ?? '').replace(/^#[^\n]*\n\s*(?:- (?:Company|Location|URL|First seen|Posted|Compensation \(posted\)|Department):[^\n]*\n)+/, '');
  const full = page.split('\n').map((l) => l.trim()).filter(Boolean);
  const teaser = full.flatMap((l, n) => (DATE_LINE.test(l) && full.slice(n + 1, n + 5).includes('-') ? [n] : []));
  const first = teaser.find((n, k) => teaser[k + 2] !== undefined && teaser[k + 1] - n <= 9 && teaser[k + 2] - teaser[k + 1] <= 9);
  // the page starts with the first teaser's title and, after the last teaser, ends or goes straight into the alert form.
  // Any other line before, between or after could be the ad: then the page stays.
  if (first !== 1) return false;
  const after = full.slice(full.indexOf('-', teaser.at(-1)) + 2).filter((l) => l !== '[...]');
  const form = after.findIndex((l) => /^(Jobbenachrichtigung einrichten|Suchbegriffe?)$/.test(l));
  const card = after.slice(0, form);      // what precedes the form: nothing, or one more card that ends without its company
  return !after.length || (form >= 0 && (form === 0 || (form <= 5 && DATE_LINE.test(card[1] ?? ''))) && after.every((l) => l.length < 160));
}

// A job board's search form read in place of the ad (new.diehl.com and career.diehl.com, 1 Jan 2027): a search-field label with its
// "show all" choice under it. Its filter lists name no other opening, so the title test below never sees it.
const SEARCH_LABEL = /^(suchbegriffe?|search term|search keywords?|keywords?|mots?[- ]cl[ée]s?)$/i;
const SHOW_ALL = /^(alle anzeigen|show all|view all|alle filter|filter zur[üu]cksetzen|reset filters?|clear (all )?filters?|tout afficher)$/i;
export function isSearchForm(text) {
  if (isTeaserList(text)) return true;
  const lines = String(text ?? '').split('\n').map((l) => l.replace(/^[\s*#-]+|\s+$/g, ''));
  return lines.some((l, i) => SEARCH_LABEL.test(l) && lines.slice(i + 1, i + 15).some((x) => SHOW_ALL.test(x)));
}

// The marks of the one-time cleanup of stored texts. 1: judged in full. 2: judged as a closed role (search form only: its employer's
// other openings of that day are no longer known), so a role that reopens still gets the full test once.
export function dueForJudging(mark, open) { return !mark || (mark === 2 && open); }
export const judgedMark = (open) => (open ? 1 : 2);

const flat = (t) => String(t ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The text names many of the employer's OTHER openings: it is a list of openings, not one of them.
 *  titles: the employer's open titles. Short titles and titles that overlap the posting's own do not count. */
export function listsOtherPostings(text, title, titles, least = 10) {
  const body = flat(text), own = flat(title);
  let found = 0;
  for (const t of titles ?? []) {
    const other = flat(t);
    if (other.length > 14 && !own.includes(other) && !other.includes(own) && body.includes(other) && ++found >= least) return true;
  }
  return false;
}
