"""What employers' own systems declare about a posting, taken from the raw answers the crawl keeps anyway (JOBCRAWL_RAW_DIR, rawcapture.mjs).

    python -m jobcrawl.enrich.declared --raw ~/atlas/raw --data <crawl data dir> [--out <data>/declared] [--all] [--check]

Before 2026-12-23 the detail readers used only the description of such an answer: working time, contract, requisition number, department,
deadline and pay stood in the store and never reached the database (190,000 values on 45,000 open positions). This step runs after every
crawl, for every open posting of scan-history.tsv, new ones included, and visits no server.

Written to --out:
  declared.jsonl.gz    one line per value: {url, part, value, evidence}
  coverage.json        per system: answers, answers without any value, and every field that was DELIVERED WITHOUT A PLACE here
  missing.txt          open postings without a stored detail answer and without board metadata (detail-backfill.mjs fetches those)
A field that a system delivers in more than 1 % of its answers and that has no place ends the step with exit code 3, so the cycle reports it.
To give it a place, map it (LABEL, posting, workday, oracle, workable) or, when it says nothing about the position, add it to KNOWN.
Results are cached per stored answer and RULES version, so a cycle only reads what is new.
"""
import argparse
import collections as C
import concurrent.futures as cf
import glob
import gzip
import html
import json
import os
import re
import sys
import time
import urllib.parse as up

from . import lists

RULES = 1      # raise when a rule changes: everything is read again


def nodes(page):
    for m in re.finditer(r"<script[^>]+type=[\"']application/ld\+json[\"'][^>]*>(.*?)</script>", page, re.S | re.I):
        try: d = json.loads(m[1].strip(), strict=False)
        except ValueError:
            try: d = json.loads(html.unescape(m[1].strip()), strict=False)
            except ValueError: continue
        for x in d if isinstance(d, list) else [d]:
            if isinstance(x, dict): yield x; yield from (y for y in x.get("@graph", []) if isinstance(y, dict)) if isinstance(x.get("@graph"), list) else ()




norm = lambda u: re.sub(r"[?&](?:utm_\w+|gh_src|source|src|ref|lang)=[^&#]*", "", str(u or "").split("#")[0]).rstrip("/").replace("http://", "https://").replace("://www.", "://")


def keys(url):
    """All forms under which the crawler may have asked for this posting."""
    u = up.urlparse(url); k = [norm(url)]
    if ".myworkday" in u.netloc:
        t = u.netloc.split(".")[0]; p = re.sub(r"^/(?:[a-z]{2}-[A-Z]{2}/)?", "", u.path); site, _, rest = p.partition("/"); k.append(norm(f"https://{u.netloc}/wday/cxs/{t}/{site}/{rest}")); k.append("wd:" + u.netloc + ":" + rest.rsplit("/", 1)[-1])
    m = re.search(r"sites/([^/]+)/(?:requisitions/(?:preview|job)|job)/(\w+)", url)
    if m: k.append(f"orc:{u.netloc}:{m[2]}")
    m = re.search(r"/j/([A-Z0-9]{8,})", u.path)
    if m and "workable" in u.netloc: k.append("wkb:" + m[1])
    return k


def asked(url):
    """The same keys from the address of a stored answer: (key, kind)."""
    if "/wday/cxs/" in url and "/job/" in url: yield norm(url), "workday"; yield "wd:" + up.urlparse(url).netloc + ":" + norm(url).rsplit("/", 1)[-1], "workday"
    elif "recruitingCEJobRequisitionDetails" in url:
        m = re.search(r"Id=(?:%22|\")?(\w+)", url)
        if m: yield f"orc:{up.urlparse(url).netloc}:{m[1]}", "oracle"
    elif "workable.com/api" in url and "/jobs/" in url: yield "wkb:" + norm(url).rsplit("/", 1)[-1], "workable"
    else: yield norm(url), "page"


LABEL = [("department", r"department|abteilung|fachbereich|bereich|organi[sz]ational unit|organisationseinheit|business unit|division|geschäftsbereich|unternehmensbereich|avdelning"), ("contract", r"vertragsart|contract type|type of contract|employment type|art der anstellung|anstellungsart|beschäftigungsart|regular/temporary|befristung|employee type|job type|hire type|type of employment|anställningsform|type de contrat|tipo de contrato"),
         ("hours", r"arbeitszeit|vollzeit ?/ ?teilzeit|working (?:time|hours)|full[- ]time ?/ ?part[- ]time|beschäftigungsgrad|schedules?|job schedule|time type|arbeitszeitmodell|pensum|employment rate|omfattning|wochenstunden|weekly hours|hours per week"), ("workplace", r"work model|workplace type|remote eligible|arbeitsmodell|work arrangement|location type|working model|remote type|remote"),
         ("start", r"eintrittsdatum|start date|starting date|startdatum|beginn|eintritt|zum nächstmöglichen|earliest start"), ("reference", r"job ?id|requisition(?: id| number)?|req(?:uisition)? ?id|kennziffer|stellen-?id|referenz(?:nummer|code)?|reference(?: number| code)?|job reference|ref(?:\.|-nr\.?)|job number|stellennummer|ausschreibungsnummer|id"),
         ("audience", r"einstiegslevel|karrierestufe|career level|experience level|job level|berufserfahrung|seniority(?: level)?|einstiegsart|entry level|zielgruppe|career stage|professional experience"), ("function", r"job family|job category|category|funktionsbereich|tätigkeitsbereich|berufsfeld|job function|function|field of work|einsatzbereich|aufgabengebiet|tätigkeitsfeld|discipline|area of expertise"), ("shifts", r"job shift|shift|schicht(?:modell)?|shift pattern"),
         ("duration", r"dauer(?: der beschäftigung)?|duration|contract duration|laufzeit|vertragsdauer"), ("deadline", r"bewerbungsfrist|bewerbungsschluss|application deadline|closing date|apply (?:by|before)|posting end date|sista ansökningsdag|bewerben bis|expiry date|end date"), ("grade", r"entgeltgruppe|pay grade|salary grade|vergütungsgruppe|job grade|eingruppierung|grade"), ("reports", r"reports to|reporting to|berichtet an|vorgesetzte[r]?"), ("travel", r"reisetätigkeit|travel(?: required| percentage)?|reisebereitschaft"),
         ("clearance", r"security clearance|clearance(?: level| required)?|sicherheitsüberprüfung"), ("education", r"education level|study level|ausbildungsniveau|abschluss|required education|minimum education"), ("openings", r"number of openings|openings|anzahl stellen|vacancies|anzahl der stellen"), ("relocation", r"relocation(?: eligible| assistance)?"), ("languages", r"languages?(?: required)?|sprachkenntnisse|working language")]
RX = [(p, re.compile(rf"^(?:{x})\s*(?:\(.{{0,20}}\))?\s*$", re.I)) for p, x in LABEL]; EMPTY = re.compile(r"^(?:all|alle|any|n/?a|none|-+|no|nein|not applicable|keine angabe|select.*|wählen.*|\*+|null|undefined|other|not specified|stellensegment|job segment|segment|\W*)$", re.I)
PROP = {"department": "department", "businessunit": "department", "shifttype": "hours", "facility": None, "adcode": "reference", "productservice": "function"}
strip = lambda x: re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", str(x or "")))).strip()


def text_of(v):
    if isinstance(v, dict): return text_of(v.get("name") or v.get("value") or v.get("credentialCategory") or v.get("description") or v.get("monthsOfExperience") and f"{int(float(v['monthsOfExperience'])) // 12} years" or "")
    if isinstance(v, list): return ", ".join(dict.fromkeys(x for x in map(text_of, v) if x))
    return strip(v)


def posting(x, add):
    x = {k[:1].lower() + k[1:]: v for k, v in x.items()}      # some sites write DatePosted
    for k, p in (("employmentType", "contract"), ("workHours", "hours"), ("validThrough", "deadline"), ("datePosted", "posted"), ("jobStartDate", "start"), ("industry", "industry_stated"), ("occupationalCategory", "function"), ("identifier", "reference"), ("uniqueJobCode", "reference"), ("benefits", "benefits"), ("incentiveCompensation", "benefits"), ("employerOverview", "_employer_text"), ("eligibilityToWorkRequirement", "permit"), ("educationRequirements", "education"), ("experienceRequirements", "years"), ("totalJobOpenings", "openings"), ("jobBenefits", "benefits"), ("skills", "keywords"), ("employmentUnit", "department"), ("securityClearanceRequirement", "clearance"), ("inLanguage", "posting_language"), ("applicationContact", "contact_email")):
        v = x.get(k)
        if k == "applicationContact": v = v.get("email") if isinstance(v, dict) else None
        v = text_of(v)
        if v and len(v) < (900 if k in ("jobBenefits", "skills", "benefits", "incentiveCompensation", "employerOverview") else 220): add(p, v[:10] if k in ("validThrough", "datePosted", "jobStartDate") and re.match(r"\d{4}-\d\d-\d\d", v) else v, "schema.org " + k)
    if "TELECOMMUTE" in str(x.get("jobLocationType") or "").upper(): add("workplace", "remote", "schema.org jobLocationType")
    b = x.get("baseSalary"); v = b.get("value") if isinstance(b, dict) else None
    if isinstance(v, dict) and (v.get("minValue") or v.get("value")): add("pay", f"{v.get('minValue') or v.get('value')}-{v.get('maxValue') or v.get('value')} {b.get('currency') or v.get('currency') or ''} per {str(v.get('unitText') or 'year').lower()}", "schema.org baseSalary")
    o = x.get("org") or x.get("hiringOrganization")
    if isinstance(o, dict):
        u = o.get("sameAs") or o.get("url"); u = u[0] if isinstance(u, list) and u else u
        if isinstance(u, str) and u.startswith("http"): add("_org_site", u, "schema.org hiringOrganization")


def workday(d, add):
    for k, p in (("timeType", "hours"), ("jobReqId", "reference"), ("startDate", "posted"), ("endDate", "deadline"), ("remoteType", "workplace"), ("country", "country"), ("jobFamily", "function")):
        v = text_of(d.get(k) if not isinstance(d.get(k), dict) else d[k].get("descriptor"))
        if v: add(p, v[:10] if k in ("startDate", "endDate") else v, "Workday " + k)


def oracle(d, add):
    for k, p in (("Category", "function"), ("RequisitionType", "audience"), ("JobGrade", "grade"), ("JobSchedule", "hours"), ("JobShift", "shifts"), ("StudyLevel", "education"), ("ContractType", "contract"), ("WorkerType", "contract"), ("WorkplaceType", "workplace"), ("Department", "department"), ("Organization", "department"), ("BusinessUnit", "department"), ("ExternalPostedEndDate", "deadline"), ("ExternalPostedStartDate", "posted"), ("NumberOfOpenings", "openings"), ("DomesticTravelRequired", "travel"), ("JobLevel", "audience"), ("LegalEmployer", None), ("Id", "reference"), ("ExternalContactEmail", "contact_email"), ("PrimaryLocationCountry", "country")):
        v = text_of(d.get(k))
        if p and v: add(p, v[:10] if "Date" in k else v, "Oracle " + k)
    for k, p in (("skills", "keywords"), ("InternationalTravelRequired", "travel")):
        v = d.get(k); v = ", ".join(dict.fromkeys(text_of(x.get("Skill") or x.get("Name") or x.get("name") or "") for x in v if isinstance(x, dict))) if isinstance(v, list) else text_of(v)
        if v.strip(", "): add(p, v, "Oracle " + k)
    if d.get("primaryLocationCoordinates"):
        c = d["primaryLocationCoordinates"]; c = c[0] if isinstance(c, list) else c
        if isinstance(c, dict) and c.get("Latitude"): add("coordinates", f"{c['Latitude']},{c.get('Longitude')}", "Oracle primaryLocationCoordinates")
    if d.get("JobFunction"): add("function", text_of(d["JobFunction"]), "Oracle JobFunction")
    for x in d.get("requisitionFlexFields") or []:      # the employer's own extra fields, by their label
        k, v = str(x.get("Prompt") or "").strip(" :"), text_of(x.get("Value")); q = next((p_ for p_, rx in RX if rx.match(k)), None)
        if q and v and len(v) < 110: add(q, v, "Oracle " + k[:30])


def workable(d, add):
    for k, p in (("department", "department"), ("type", "contract"), ("workplace", "workplace"), ("published", "posted"), ("industry", "industry_stated"), ("function", "function"), ("experience", "audience"), ("education", "education"), ("language", "posting_language")):
        v = text_of(d.get(k))
        if v: add(p, v[:10] if k == "published" else v.replace("_", " "), "Workable " + k)


def page(p, add):
    found = False
    for x in nodes(p):
        t = x.get("@type")
        if "JobPosting" in (t if isinstance(t, list) else [t]): posting(x, add); found = True; break
    for k, v in re.findall(r"data-careersite-propertyid=\"(\w+)\"[^>]*>(.*?)</span>", p, re.S):
        if PROP.get(k) and 1 < len(strip(v)) < 90: add(PROP[k], strip(v), "SuccessFactors " + k)
    b = re.sub(r"<(script|style|noscript|svg|nav|footer|select|option|form)\b.*?</\1>", "\n", p, flags=re.S | re.I); lines = [strip(x).strip("•·|- ") for x in re.split(r"</?(?:p|div|li|ul|td|th|tr|dt|dd|h\d|br|section|span|b|strong|label)\b[^>]*>|\n", b)]; lines = [x for x in lines if x]; seen = C.Counter(lines)
    for i, l in enumerate(lines):
        if len(l) > 170: continue
        k, c, v = l.partition(":")
        if not c or not v.strip(): k, v = l.rstrip(": "), lines[i + 1] if i + 1 < len(lines) and l.endswith(":") else ""      # the label stands alone only when it ends with a colon
        k, v = k.strip(), v.strip(" :")
        if not v and i + 1 < len(lines): v = lines[i + 1].strip(" :") if len(k) < 34 and seen[l] == 1 else ""
        if not v or len(k) > 40 or len(v) > 110 or EMPTY.match(v): continue
        q = next((p_ for p_, rx in RX if rx.match(k)), None)
        if not q or any(rx.match(v) for _, rx in RX): continue
        if q == "department" and re.search(r"\b(?:gmbh|ag|se|kg|ltd|inc|corporation|s\.?a\.?|ab)\b", v, re.I): continue      # the legal entity, not the department
        if q == "reference" and not re.search(r"\d", v) or q in ("reference",) and len(v) > 30 or q == "openings" and not re.fullmatch(r"\d{1,3}", v): continue
        if ":" not in l and q in ("department", "function", "languages", "workplace", "start", "education", "travel", "reference", "duration", "deadline"): continue      # without a colon only unmistakable labels
        add(q, v, "line " + k[:30])
    return found


KNOWN = {"workday": {"id", "title", "jobDescription", "location", "postedOn", "startDate", "endDate", "timeType", "jobReqId", "jobPostingId", "jobPostingSiteId", "country", "canApply", "posted", "includeResumeParsing", "jobRequisitionLocation", "externalUrl", "questionnaireId", "secondaryQuestionnaireId", "remoteType", "additionalLocations", "jobFamily", "logoImage", "timeLeftToApply", "jobPostingEndDateAsText", "videoInfo", "videoUrl", "supplementaryQuestionnaireId"},
         "schema.org": {"@context", "@type", "@id", "title", "name", "description", "url", "hiringOrganization", "jobLocation", "directApply", "image", "baseSalary", "jobLocationType", "applicantLocationRequirements", "employmentType", "workHours", "validThrough", "datePosted", "jobStartDate", "industry", "occupationalCategory", "identifier", "educationRequirements", "experienceRequirements", "totalJobOpenings", "jobBenefits", "skills", "employmentUnit", "securityClearanceRequirement", "inLanguage", "applicationContact", "qualifications", "responsibilities", "mainEntityOfPage", "salaryCurrency", "employerOverview", "uniqueJobCode", "benefits", "incentiveCompensation", "eligibilityToWorkRequirement", "jobImmediateStart", "id", "sameAs"},
         "oracle": {"Id", "Title", "Category", "RequisitionType", "JobGrade", "JobSchedule", "JobShift", "StudyLevel", "ContractType", "WorkerType", "WorkplaceType", "Department", "Organization", "BusinessUnit", "ExternalPostedEndDate", "ExternalPostedStartDate", "NumberOfOpenings", "DomesticTravelRequired", "JobLevel", "ExternalContactEmail", "PrimaryLocationCountry", "ExternalDescriptionStr", "ShortDescriptionStr", "ExternalResponsibilitiesStr", "ExternalQualificationsStr", "PrimaryLocation", "JobFunction", "JobFunctionCode", "requisitionFlexFields", "skills", "InternationalTravelRequired", "primaryLocationCoordinates", "workLocation", "secondaryLocations", "otherWorkLocations", "TrendingFlag", "HotJobFlag", "RequisitionId", "GeographyId", "GeographyNodeId", "ContentLocale", "BusinessUnitId", "OrganizationId", "LegalEmployerId", "JobFamilyId", "WorkplaceTypeCode", "ApplyWhenNotPostedFlag", "BeFirstToApplyFlag", "ObjectVerNumberProfile", "CorporateDescriptionStr", "OrganizationDescriptionStr", "InternalQualificationsStr", "InternalResponsibilitiesStr"}}


def one(job):
    """(url, kind, raw text or path) -> (kind, facts, unknown fields)"""
    url, kind, raw = job; got, new = {}, C.Counter()

    def add(p, v, ev):
        if v and p not in got and not EMPTY.match(v): got[p] = (v[:600], ev)

    def seen(system, d):
        for k, v in d.items():
            if (k[:1].lower() + k[1:] if system == "schema.org" else k) not in KNOWN[system] and v not in (None, "", [], {}, False): new[f"{system}.{k}"] += 1
    try:
        if raw.endswith(".gz") and len(raw) < 200: raw = gzip.open(raw, "rb").read(3000000).decode("utf-8", "ignore")
        d = json.loads(raw) if kind in ("workday", "oracle", "workable") else None
        if kind == "workday": d = d.get("jobPostingInfo") or d; workday(d, add); seen("workday", d)
        elif kind == "oracle": d = (d.get("items") or [{}])[0]; oracle(d, add); seen("oracle", d)
        elif kind == "workable": workable(d, add)
        elif kind == "page":
            page(raw, add)
            for x in nodes(raw):
                t = x.get("@type")
                if "JobPosting" in (t if isinstance(t, list) else [t]): seen("schema.org", x); break
    except Exception as e: return kind + " failed: " + type(e).__name__, url, [], new
    return kind if got else kind + ", nothing found", url, [(p, v, ev) for p, (v, ev) in got.items()], new


def index(raw_dir, want):
    """The newest stored answer of each wanted posting: url -> (kind, sha256)."""
    got = {}
    for f in sorted(glob.glob(os.path.join(raw_dir, 'index', '*.jsonl')), reverse=True):
        day = {}
        with open(f, encoding='utf-8', errors='ignore') as g:
            for line in g:
                if '"sha256"' not in line:
                    continue
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                for k, kind in asked(r.get('url') or ''):
                    u = want.get(k)
                    if u and u not in got:
                        day[u] = (kind, r['sha256'])
        got.update(day)
        if len(got) == len(set(want.values())):
            break
    return got


def unplaced(answers, new, share=.01, least=20):
    """Fields that systems deliver regularly and that have no place: the alarm."""
    def total(k):
        system = k.rsplit('.', 1)[0]      # "schema.org.skills" -> "schema.org", counted among the pages
        return answers.get('page' if system == 'schema.org' else system, 0)
    return sorted(k for k, n in new.items() if n >= least and n > share * total(k))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--raw', default=os.environ.get('JOBCRAWL_RAW_DIR'))
    ap.add_argument('--data')
    ap.add_argument('--out')
    ap.add_argument('--all', action='store_true', help='closed postings too (complete backfill)')
    ap.add_argument('--workers', type=int, default=3)
    a = ap.parse_args(argv)
    if not a.raw or not a.data:
        ap.print_help()
        return 0
    t0 = time.time()
    out = a.out or os.path.join(a.data, 'declared')
    os.makedirs(out, exist_ok=True)
    want, urls, rows = {}, [], []
    with open(os.path.join(a.data, 'scan-history.tsv'), encoding='utf-8', errors='ignore') as g:
        for line in g:
            x = line.rstrip('\n').split('\t')
            if len(x) > 6 and x[0].startswith('http'):
                rows.append((x[0], x[2]))
            if len(x) > 6 and x[0].startswith('http') and (x[6] == 'open' or a.all and x[6] in ('gone', 'dup')):
                urls.append(x[0])
                for k in keys(x[0]):
                    want.setdefault(k, x[0])
    got = index(a.raw, want)
    cache_file, cache = os.path.join(out, 'cache.jsonl.gz'), {}
    if os.path.exists(cache_file):
        with gzip.open(cache_file, 'rt', encoding='utf-8') as g:
            for line in g:
                r = json.loads(line)
                if r['rules'] == RULES:
                    cache[(r['url'], r['sha'])] = r
    todo = [(u, k, os.path.join(a.raw, 'objects', h[:2], h + '.gz')) for u, (k, h) in got.items() if (u, h) not in cache]
    keep = [cache[(u, h)] for u, (k, h) in got.items() if (u, h) in cache]
    print(f'{len(urls)} postings, {len(got)} with a stored detail answer, {len(todo)} new or changed', flush=True)
    with cf.ProcessPoolExecutor(a.workers) as ex:
        for i, (how, url, facts, new) in enumerate(ex.map(one, todo, chunksize=40)):
            keep.append({'url': url, 'sha': got[url][1], 'rules': RULES, 'kind': got[url][0], 'how': how, 'facts': facts, 'new': new})
            if i % 10000 == 9999:
                print(f'{i + 1}/{len(todo)} read, {time.time() - t0:.0f} s', flush=True)
    known = {r['url']: r for r in keep}      # what a list says fills the places the posting's own answer leaves empty
    more, unnamed = lists.collect(a.raw, a.data, out, rows, a.workers)
    wanted, listed = set(urls), []
    for u, f in more.items():
        if u in wanted:
            own = {p for p, _, _ in known[u]['facts']} if u in known else set()
            listed.append((u, [x for x in f if x[0] not in own]))
    answers, empty, new, parts = C.Counter(), C.Counter(), C.Counter(), C.Counter()
    for tmp, name, lines in ((cache_file + '.tmp', cache_file, (json.dumps(r, ensure_ascii=False) for r in keep)),
                             (os.path.join(out, 'declared.tmp'), os.path.join(out, 'declared.jsonl.gz'), (json.dumps({'url': r['url'], 'part': p, 'value': v, 'evidence': e}, ensure_ascii=False) for r in [*keep, *({'url': u, 'facts': f} for u, f in listed)] for p, v, e in r['facts']))):
        with gzip.open(tmp, 'wt', encoding='utf-8') as g:
            for line in lines:
                g.write(line + '\n')
        os.replace(tmp, name)
    for r in keep:
        answers[r['kind']] += 1
        new.update(r['new'])
        parts.update(p for p, _, _ in r['facts'])
        if not r['facts'] and not more.get(r['url']):
            empty[up.urlparse(r['url']).netloc] += 1
    parts.update(p for _, f in listed for p, _, _ in f)
    meta = os.path.join(a.data, 'job-meta.json')
    have = set(json.load(open(meta, encoding='utf-8')).get('jobs', {})) if os.path.exists(meta) else set()
    missing = [u for u in urls if u not in got and u not in have and u not in more]
    with open(os.path.join(out, 'missing.txt'), 'w', encoding='utf-8') as g:
        g.write('\n'.join(missing))
    alarm = unplaced(answers, new)
    with open(os.path.join(out, 'coverage.json'), 'w', encoding='utf-8') as g:
        json.dump({'made': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'rules': RULES, 'answers': answers, 'values': parts, 'postings_with_list_fields': len(listed), 'list_names_without_a_place': unnamed.most_common(200), 'delivered_without_a_place': new.most_common(200), 'alarm': alarm, 'hosts_without_a_value': empty.most_common(100), 'postings_without_an_answer': len(missing)}, g, indent=1)
    print(f'result: {sum(answers.values())} answers, {sum(parts.values())} values, {sum(empty.values())} answers without a value, {len(missing)} postings without an answer, {time.time() - t0:.0f} s', flush=True)
    if alarm:
        print('DELIVERED WITHOUT A PLACE: ' + ', '.join(f'{k} ({new[k]})' for k in alarm), flush=True)
        return 3
    return 0


if __name__ == '__main__':
    sys.exit(main())
