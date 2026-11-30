// Own-site careers pages (crawler/careers-page.mjs, provider careers_page) and the profiler's discovery helpers: synthetic pages shaped
// like the small company sites of the board-discovery benchmark (WordPress lists, "read more" links under headings, postings written on
// the page, embedded JSON) and the negatives that must yield no list. No network.   Run: node --test crawler/tests/careers-page.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJobs, canonicalUrl, nextPageUrl, careersContext, embeddedJson } from '../careers-page.mjs';
import { genericProviders } from '../providers-generic.mjs';
import { guessPaths, guessSubdomains, homeAlternatives, careersFromLocs, relatedPage } from '../profiler/cascade.mjs';
import { identifyPlatforms } from '../profiler/platforms.mjs';
import { titleScore, isRoleTitle } from '../profiler/detect.mjs';

const page = (main, { nav = true } = {}) => `<!doctype html><html><head><title>Karriere - Acme</title><script>var x=1;</script></head><body>
${nav ? '<nav class="main-nav"><a href="/produkte/">Produkte</a><a href="/projekte/">Projekte</a><a href="/karriere/">Karriere</a><a href="/kontakt/">Kontakt</a></nav>' : ''}
<main>${main}</main><footer><a href="/impressum/">Impressum</a><a href="/datenschutz/">Datenschutz</a></footer></body></html>`;

test('multilingual titles: person nouns are roles, topic words are not', () => {
  for (const t of ['Ingénieur qualité (H/F)', 'Ingegnere di sistema', 'Desarrollador backend', 'Inženýr kvality', 'Medewerker logistiek', 'Indkøber', 'Projektleder (m/k)', 'Programista Java']) {
    assert.ok(titleScore(t) >= 0.6, t);
    assert.ok(isRoleTitle(t), t);
  }
  for (const t of ['Look at our RS.500 Project', 'Data Platform', 'Customer Service', 'Unsere Projekte', 'Nos valeurs']) assert.equal(isRoleTitle(t), false, t);
});

test('headings: postings written on the page under an open-positions heading get #fragment URLs and their text', () => {
  const html = page(`<h1>Arbeiten bei Acme</h1><h2>Offene Stellen</h2>
    <h3>Embedded Software Engineer (m/w/d)</h3><p>Du entwickelst Firmware für Satelliten.</p><ul><li>C/C++</li></ul>
    <h3>Mechaniker für die Endmontage (m/w/d)</h3><p>Montage von Baugruppen.</p>
    <h3>Initiativbewerbung</h3><p>Schick uns deine Unterlagen.</p>
    <h2>Was wir bieten</h2><h3>Flexible Arbeitszeiten</h3><h3>Teamevents</h3>`);
  const r = extractJobs(html, 'https://acme.example/karriere/');
  assert.equal(r.method, 'headings');
  assert.deepEqual(r.jobs.map((j) => j.title), ['Embedded Software Engineer (m/w/d)', 'Mechaniker für die Endmontage (m/w/d)']);
  assert.equal(r.jobs[0].url, 'https://acme.example/karriere/#embedded-software-engineer-m-w-d');
  assert.match(r.jobs[0].description, /Firmware für Satelliten/);
  assert.doesNotMatch(r.jobs[0].description, /Montage von Baugruppen/);
});

test('headings: a "no openings" section yields no list', () => {
  const html = page('<h2>Offene Stellen</h2><p>Derzeit haben wir leider keine offenen Stellen.</p><h3>Werkstudent (m/w/d)</h3>');
  assert.equal(extractJobs(html, 'https://acme.example/karriere/').jobs.length, 0);
});

test('links: generic "read more" links titled by the heading above them, root-level detail slugs', () => {
  const card = (t, slug) => `<div class="job"><h3>${t}</h3><p>Fuldtid, Aarhus</p><a class="btn" href="https://www.acme.example/${slug}/">Læs mere om jobbet &gt;&gt;</a></div>`;
  const html = page(`<h1>Job</h1>${card('Industritekniker', 'industritekniker')}${card('Indkøber', 'indkoeber')}${card('Kvalitetsingeniør', 'kvalitet')}${card('Montagemedarbejder', 'montage')}`);
  const r = extractJobs(html, 'https://www.acme.example/job/');
  assert.equal(r.method, 'links');
  assert.deepEqual(r.jobs.map((j) => [j.title, j.url]), [
    ['Industritekniker', 'https://www.acme.example/industritekniker/'], ['Indkøber', 'https://www.acme.example/indkoeber/'],
    ['Kvalitetsingeniør', 'https://www.acme.example/kvalitet/'], ['Montagemedarbejder', 'https://www.acme.example/montage/'],
  ]);
});

test('links: one or two roles on a careers page are a list; navigation and product links are not', () => {
  const one = page('<h1>Careers</h1><p>We are growing.</p><div class="post"><a href="/node/47">Senior analog IC design engineer</a></div><div class="post"><a href="/node/41">Analog IC design engineer</a></div>');
  const r = extractJobs(one, 'https://acme.example/careers');
  assert.deepEqual(r.jobs.map((j) => j.url), ['https://acme.example/node/47', 'https://acme.example/node/41']);
  // a careers page whose only content links are a project and a case study: no list
  const none = page('<h1>Check out our jobs</h1><a href="/wp-content/uploads/stelle.pdf">Stellenanzeige Konstrukteur</a><h4>Look at our RS.500 Project</h4><a href="/projects/">find out more</a><h4>Competences</h4><a href="/competences/">find out more</a>');
  assert.equal(extractJobs(none, 'https://acme.example/career/').jobs.length, 0);
  // a product grid on a non-careers page: topic words, no roles
  const grid = page(['Data Platform', 'Service Portal', 'Production Suite', 'Quality Manager Pro'].map((t, i) => `<div class="card"><a href="/products/p${i}/">${t}</a></div>`).join(''));
  assert.equal(extractJobs(grid.replace('Karriere - Acme', 'Products - Acme'), 'https://acme.example/products/').jobs.length, 0);
});

test('links: the open application and links into navigation are left out', () => {
  const html = page(`<h2>Current openings</h2><ul class="jobs">
    <li><a href="/careers/rf-engineer">RF Engineer (f/m/d)</a></li><li><a href="/careers/test-technician">Test Technician (f/m/d)</a></li>
    <li><a href="/careers/thermal-engineer">Thermal Engineer (f/m/d)</a></li><li><a href="/careers/open">Spontaneous application</a></li></ul>`);
  const r = extractJobs(html, 'https://acme.example/careers/');
  assert.deepEqual(r.jobs.map((j) => j.title), ['RF Engineer (f/m/d)', 'Test Technician (f/m/d)', 'Thermal Engineer (f/m/d)']);
});

test('microdata and embedded JSON (an Inertia data-page attribute)', () => {
  const md = page(`<div itemscope itemtype="https://schema.org/JobPosting"><h2 itemprop="title">Systems Engineer</h2><a itemprop="url" href="/jobs/1">more</a><span itemprop="addressLocality">Bremen</span><meta itemprop="datePosted" content="2026-11-02"></div>
    <div itemscope itemtype="https://schema.org/JobPosting"><h2 itemprop="title">AIT Technician</h2><a itemprop="url" href="/jobs/2">more</a></div>`);
  const r = extractJobs(md, 'https://acme.example/jobs/');
  assert.equal(r.method, 'microdata');
  assert.deepEqual(r.jobs[0], { title: 'Systems Engineer', url: 'https://acme.example/jobs/1', location: 'Bremen', department: '', postedAt: '2026-11-02' });
  const props = { props: { vacancies: [
    { id: 1, title: 'Senior Data Engineer', url: 'https://jobs.acme.example/nl/senior-data-engineer', city: 'Brussel' },
    { id: 2, title: 'GIS Analist', url: 'https://jobs.acme.example/nl/gis-analist', city: 'Leuven' },
    { id: 3, title: 'Projectleider infrastructuur', url: 'https://jobs.acme.example/nl/projectleider', city: 'Gent' },
  ] } };
  const html = `<html><body><div id="app" data-page="${JSON.stringify(props).replace(/"/g, '&quot;')}"></div></body></html>`;
  assert.equal(embeddedJson(html).length, 1);
  const e = extractJobs(html, 'https://jobs.acme.example/nl');
  assert.equal(e.method, 'embedded');
  assert.deepEqual(e.jobs.map((j) => [j.title, j.url, j.location]), [
    ['Senior Data Engineer', 'https://jobs.acme.example/nl/senior-data-engineer', 'Brussel'], ['GIS Analist', 'https://jobs.acme.example/nl/gis-analist', 'Leuven'],
    ['Projectleider infrastructuur', 'https://jobs.acme.example/nl/projectleider', 'Gent'],
  ]);
});

test('a pinned method reads only that extractor; stable URLs and the next page', () => {
  const html = page('<h2>Open positions</h2><h3>Firmware Engineer (m/f/d)</h3><p>x</p>');
  assert.equal(extractJobs(html, 'https://acme.example/careers/', { method: 'links' }).jobs.length, 0);
  assert.equal(extractJobs(html, 'https://acme.example/careers/', { method: 'headings' }).jobs.length, 1);
  assert.equal(canonicalUrl('/jobs/7?utm_source=x&id=7&fbclid=y#apply', 'https://Acme.example/careers/'), 'https://acme.example/jobs/7?id=7');
  assert.equal(nextPageUrl('<a href="?page=2" rel="next">2</a>', 'https://acme.example/jobs/'), 'https://acme.example/jobs/?page=2');
  assert.equal(nextPageUrl('<a href="/jobs/p/2">Weiter »</a>', 'https://acme.example/jobs/'), 'https://acme.example/jobs/p/2');
  assert.equal(nextPageUrl('<a href="https://other.example/2">Next</a>', 'https://acme.example/jobs/'), '');
  assert.deepEqual(careersContext('<h2>Posizioni aperte</h2>', 'https://acme.example/azienda/'), { section: true, url: false, title: false, any: true });
});

test('provider careers_page: pages walked, nothing found on a non-page is an error, descriptions of on-page postings', async () => {
  const p = genericProviders.careers_page;
  const real = globalThis.fetch;
  const web = {
    'https://acme.example/careers/': page(`<h2>Open positions</h2><ul class="jobs"><li><a href="/careers/a">RF Engineer (f/m/d)</a></li><li><a href="/careers/b">Test Technician (f/m/d)</a></li><li><a href="/careers/c">Thermal Engineer (f/m/d)</a></li></ul><a rel="next" href="/careers/?page=2">2</a>`),
    'https://acme.example/careers/?page=2': page(`<h2>Open positions</h2><ul class="jobs"><li><a href="/careers/d">Buyer (f/m/d)</a></li><li><a href="/careers/e">Quality Engineer (f/m/d)</a></li><li><a href="/careers/f">Welder (f/m/d)</a></li></ul>`),
    'https://acme.example/onpage/': page('<h2>Offene Stellen</h2><h3>Werkstudent Konstruktion (m/w/d)</h3><p>CAD und Zeichnungen.</p>'),
    'https://acme.example/down/': 'Service temporarily unavailable',
  };
  globalThis.fetch = async (u) => (web[u] !== undefined ? new Response(web[u], { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('nf', { status: 404 }));
  try {
    const jobs = await p.fetch('https://acme.example/careers/', { method: 'links' });
    assert.equal(jobs.length, 6);
    assert.equal(jobs[3].url, 'https://acme.example/careers/d');
    await assert.rejects(p.fetch('https://acme.example/down/', {}), /careers_page: unexpected answer/);
    const on = await p.fetch('https://acme.example/onpage/', { method: 'headings' });
    assert.equal(on.length, 1);
    assert.match(await p.fetchDescription(on[0]), /CAD und Zeichnungen/);
  } finally { globalThis.fetch = real; }
});

test('discovery helpers: paths by language, subdomains, home alternatives, sitemap careers page, related domains', () => {
  assert.deepEqual(guessPaths('', 'https://www.acme.it/').slice(0, 2), ['/lavora-con-noi', '/carriere']);
  assert.deepEqual(guessPaths('DE', 'https://acme.com/').slice(0, 3), ['/karriere', '/jobs', '/stellenangebote']);
  assert.ok(guessPaths('', 'https://acme.com/').includes('/careers'));
  assert.deepEqual(guessSubdomains('https://www.acme.de/'), ['https://jobs.acme.de/', 'https://careers.acme.de/', 'https://karriere.acme.de/']);
  assert.deepEqual(homeAlternatives('https://acme.com/'), ['https://www.acme.com/', 'http://acme.com/']);
  assert.equal(careersFromLocs(['https://acme.com/about/', 'https://acme.com/en/company/careers/', 'https://acme.com/careers/', 'https://acme.com/careers/engineer-1/']), 'https://acme.com/careers/');
  const doms = new Set(['acme-space.com']);
  assert.equal(relatedPage({ html: '<a href="https://www.acme-space.com/imprint">Imprint</a>' }, doms, 'Acme Space'), true);
  assert.equal(relatedPage({ html: '<title>Careers | Acme Group</title>' }, doms, 'Acme'), true);
  assert.equal(relatedPage({ html: '<title>Jobs at Other Corp</title><a href="https://other.example/">x</a>' }, doms, 'Acme Space'), false);
});

test('Recruitee on the employer\'s own host: markup names the platform, the origin is the slug', () => {
  const html = '<html><head><link href="https://recruiteecdn.com/image/upload/x.png"></head><body><script>window.recruitee.customIntegrationsApi={}</script></body></html>';
  const r = identifyPlatforms({ pages: [{ url: 'https://jobs.acme-europe.com/', html }] }).find((x) => x.id === 'recruitee');
  assert.ok(r);
  assert.equal(r.slug, 'https://jobs.acme-europe.com');
});

test('on-page postings: a plain "Jobs" heading, contact and shared links are not posting URLs, "no openings" in the heading', () => {
  const html = page(`<header><h2>Jobs</h2></header><h4>We are looking for people to join our team.</h4>
    <h4>Produktionsmitarbeiter*in Montage (m/w/d)</h4><p>Bewerbung an <a href="/contact.html">Kontakt</a></p>
    <h4>Prüftechniker (m/w/d)</h4><p><a href="/bewerben/">Jetzt bewerben</a></p><h4>Konstrukteur (m/w/d)</h4><p><a href="/bewerben/">Jetzt bewerben</a></p>`, { nav: false });
  const r = extractJobs(html, 'https://acme.example/jobs.html');
  assert.equal(r.method, 'headings');
  assert.deepEqual(r.jobs.map((j) => j.url), ['https://acme.example/jobs.html#produktionsmitarbeiter-in-montage-m-w-d',
    'https://acme.example/jobs.html#pruftechniker-m-w-d', 'https://acme.example/jobs.html#konstrukteur-m-w-d']);
  assert.equal(extractJobs(page('<h2>Aucun poste à pourvoir pour le moment.</h2><h3>Ingénieur mécanique (H/F)</h3>'), 'https://acme.example/recrutement').jobs.length, 0);
  // a role heading whose only link is the contact page: no posting link list
  const contact = page('<h1>Careers</h1><div class="c"><h3>Systems engineer, platform (OBC, AOCS)</h3><a href="/contact/">Get in touch</a></div>');
  assert.equal(extractJobs(contact, 'https://acme.example/company/careers/', { method: 'links' }).jobs.length, 0);
});

test('a category link (Ausbildung, Apprenticeships) is not a posting; named entities in titles are decoded', () => {
  const html = page('<h1>Karriere</h1><div class="c"><a href="/karriere/ausbildung/">Ausbildung</a></div><div class="d"><a href="/en/berufseinsteiger/">Apprenticeships</a></div>');
  assert.equal(extractJobs(html, 'https://acme.example/karriere/').jobs.length, 0);
  const ent = page('<h2>Offene Stellen</h2><h3>Vertriebsmitarbeiter im Au&szlig;endienst (m/w/d)</h3><p>x</p>');
  assert.equal(extractJobs(ent, 'https://acme.example/karriere/').jobs[0].title, 'Vertriebsmitarbeiter im Außendienst (m/w/d)');
});

test('"Commercial sites" is not a role; a speculative application is not a posting', () => {
  assert.equal(isRoleTitle('Commercial sites'), false);
  assert.equal(isRoleTitle('COMMERCIALE - JUNIOR'), true);
  const html = page('<h1>Career</h1><div class="j"><a href="/career/jobs/speculative-application">Speculative Application (Full-time or intern)</a></div>');
  assert.equal(extractJobs(html, 'https://acme.example/career').jobs.length, 0);
});

test('shared hosting, staff directories and category titles yield no postings', () => {
  const wp = page('<h1>Careers</h1><div class="p"><a href="https://jobs.wordpress.com/2008/08/25/php-developer/">PHP Developer (m/w/d)</a></div>');
  assert.equal(extractJobs(wp, 'https://acme.wordpress.com/careers/').jobs.length, 0);
  const staff = page('<h2>Kontakt Karriere</h2><ul class="people">' + ['Anna A', 'Berit B', 'Cato C'].map((n, i) => `<li><a href="/nb/profile/p${i}">${n} Seniorkonsulent</a></li>`).join('') + '</ul>');
  assert.equal(extractJobs(staff, 'https://uni.example/nb/karriere').jobs.length, 0);
  const cat = page('<h2>Open positions</h2><h3>Internships, traineeships and thesis collaborations</h3><p>x</p>');
  assert.equal(extractJobs(cat, 'https://acme.example/careers/').jobs.length, 0);
});
