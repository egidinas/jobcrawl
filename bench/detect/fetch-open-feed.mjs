// madenetwork.de's public jobs feeds (main + every region file, all pages, 1 req/s) -> catalog-open.json = [{company,last_seen}] (open postings)
import { writeFileSync } from 'node:fs';
const regions = 'australia europe germany-other global-other japan-asia-pacific munich-bavaria new-zealand remote singapore uae-middle-east united-states'.split(' ');
const starts = ['https://madenetwork.de/jobs.json', ...regions.map((r) => `https://madenetwork.de/jobs-region-${r}.json`)];
const out = []; let n = 0;
for (const s of starts) {
  let url = s;
  while (url) {
    const r = await fetch(url, { headers: { 'user-agent': 'jobcrawl-bench (+https://github.com/egidinas/jobcrawl)' } });
    if (!r.ok) { console.log(`ERR ${url} ${r.status}`); break; }
    const j = await r.json(); n++;
    for (const it of j.items ?? []) out.push({ company: it.company, last_seen: it.last_seen, url: it.url, slug: it.company_slug });
    console.log(`page ${n} ${url.split('/').pop()} items=${j.items?.length} total=${out.length} ${new Date().toISOString()}`);
    url = j.next_url; await new Promise((s2) => setTimeout(s2, 1000));
  }
}
writeFileSync('catalog-open.json', JSON.stringify(out));
console.log(`done pages=${n} rows=${out.length} companies=${new Set(out.map((x) => x.company)).size}`);
