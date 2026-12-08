// Careers words in URLs and link texts, shared by ats-resolve's site scan (which links to follow from a company's home page) and the
// careers-page extractor (whether a page is a careers context). One list, so both read a company's careers page the same way.
//
// Nordic and Dutch forms were added 2026-12-08 from the [P12] discovery rounds: Swedish, Norwegian, Danish and Finnish employers link
// their careers pages as /karriar, /karriär (%C3%A4 in an href), /jobba-hos-oss, /lediga-tjanster, /ledige-stillinger, /tyopaikat or
// /avoimet-tyopaikat, which the earlier English/German list did not follow; in the probes that left about one company in three without
// its careers page read.

// Path or link-text forms of a careers page.
export const CAREER_WORDS = [
  'karriere', 'career', 'jobs?(?:[/._-]|$)', 'stellen', 'vacanc', 'vacature', 'werken-bij', 'emploi', 'carriere', 'carrera', 'empleo', 'lavora',
  'kariera', 'cariere', 'volna-mista', 'pozice', 'stilling', 'join-?us', 'work-with', 'openings', 'recrut',
  // Nordic: Swedish karriär (also percent-encoded), jobba / jobb, lediga (tjänster), arbeta hos; Norwegian / Danish ledige stillinger,
  // jobbe hos; Finnish työpaikat / avoimet, rekrytointi
  'karri(?:a|\\u00e4|%c3%a4)r', 'jobba(?:[/._-]|$)', 'jobb(?:[/._-]|$)', 'lediga', 'ledige', 'arbeta-(?:hos|med)', 'jobbe-(?:hos|i)',
  'ty(?:o|\\u00f6|%c3%b6)paik', 'avoimet', 'rekryt',
];
export const CAREER_RX = new RegExp(CAREER_WORDS.join('|'), 'i');

// Hosts of an ATS vendor that are a login or app shell, never one employer's board: a detector must not read their first label as a
// slug (app.teamtailor.com/login and tt.teamtailor.com/login/sso are employee-login links on many careers pages).
export const VENDOR_SHELL_LABELS = new Set(['www', 'app', 'tt', 'login', 'sso', 'auth', 'api', 'static', 'assets', 'cdn', 'media', 'help',
  'support', 'status', 'docs', 'admin', 'mail', 'apply', 'jobs', 'careers', 'career']);
