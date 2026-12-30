"""Fields that employers' systems deliver in their LIST answers (search results, feeds), taken from the raw answers the crawl keeps anyway.

Many systems never answer a single posting in a readable form, but their list says department, contract, hours, workplace, pay or requisition
number for every entry. This module finds the entries of any JSON list, matches each to a known posting and names its fields by one table (NAMES),
so a new system needs no code. It visits no server. Used by declared.py; a field no name fits is reported, never dropped in silence.

An entry belongs to a posting only if an id of the entry stands in the posting's address AND the titles agree. Short ids are only trusted on the
same site; if two postings remain, the one of the same tenant is taken, else none.
"""
import collections as C
import gzip
import html
import json
import multiprocessing
import os
import re
import urllib.parse as up

RULES = 2      # raise when a rule changes: every stored list is read again
strip = lambda x: re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", str(x if x is not None else "")))).strip()
flat = lambda k: re.sub(r"[^a-z]", "", k.lower())
EMPTY = re.compile(r"^(?:all|any|n/?a|none|-+|not applicable|null|undefined|other|not specified|false|0|\W*)$", re.I)
TITLE = re.compile(r"^(?:title|name|jobtitle|displayjobtitle|requisitiontitle|jobopeningname|positiontitle|postingtitle|unifiedstandardtitle|label|text|displayname|jobname|job_title)$")
IDKEY = re.compile(r"^id_|(?:id|code|url|uri|link|path|number|ref|slug|uuid|guid|key|shortcode|href)$", re.I)
# (place in the database, names of the field in any system, longest sensible value)
NAMES = [("department", r"departments?(?:name|label)?|team(?:name)?|businessunit(?:name)?|division|orgunit|organization(?:name|alunit)?|abteilung", 120),
         ("contract", r"employmenttypes?|employmenttypecode|positionofferingcode|employmentstatus(?:label)?|contracttype|typeofemployment|jobtype|positiontype|workertype|contract", 80),
         ("hours", r"(?:job)?schedule(?:type)?|positionschedulecodes?|timetype|worklevel(?:code)?|workinghours|worktime|fulltimeparttime|workschedule|employmenttime", 80),
         ("workplace", r"workspacetype|onsite|hybrid|workplacetype|workplace|remote(?:type|status|option)?|locationtype|workmodel|telecommuting|hasvirtuallocation|isremote", 60),
         ("function", r"(?:job)?categor(?:y|ies)(?:name|label)?|job(?:family|function)|function(?:alarea)?|categorycode|discipline|occupationalcategory|fieldofwork", 160),
         ("industry_stated", r"industr(?:y|ies)|sector", 120),
         ("audience", r"experience(?:level|code)?|positionlevels?|careerlevel|seniority(?:level)?|joblevel|entrylevel", 80),
         ("education", r"education(?:level|code)?|degree(?:level)?|studylevel", 120),
         ("reference", r"requisition(?:number|code)|req(?:uisition)?id|jobreqid|clientrequisitionid|reference(?:number|code|id)?|refnumber|idicims|jobnumber|jobcode", 40),
         ("posted", r"posted(?:date|at|on)?|postdate|published(?:on|at|date)?|publicationdate|date(?:posted|published)|postingstarttimestamputc|postingeffectivedate|releaseddate|firstpublished", 40),
         ("deadline", r"postingexpirytimestamputc|closingdate|(?:application)?deadline|expir(?:y|es|ation)(?:date|at|on)?|validthrough|enddate|applyby|unpublishat", 40),
         ("start", r"startdate|jobstartdate|entrydate|availablefrom", 40),
         ("country", r"country(?:name)?|countrycode", 60), ("posting_language", r"language|locale|postinglanguage|langcode", 20),
         ("languages", r"requiredlanguages?|languagesrequired", 120), ("openings", r"numberofopenings|numberofvacancies|openings|vacancies|numberofposts|positionsavailable", 4),
         ("years", r"minimum(?:years)?experience|minyearsexperience", 30), ("travel", r"travel(?:required|percentage)?", 60), ("clearance", r"(?:security)?clearance(?:level|required)?", 80), ("grade", r"(?:pay|salary|job)grade", 40), ("shifts", r"shift(?:type|name)?|jobshift", 60),
         ("keywords", r"skills?|tags|keywords", 600), ("benefits", r"perks|benefitslist", 600),
         ("_requirements", r"(?:basic|minimum|required|preferred)?(?:_)?qualifications?|requirements?(?:html|text)?|skillsknowledgeexpertise|yourprofile|candidateprofile", 9000), ("_tasks", r"(?:key)?responsibilit(?:y|ies)(?:html|text)?|duties|tasks", 9000), ("_offer", r"benefits(?:html|text)?|whatweoffer", 9000)]
NAMES = [(p, re.compile(rf"^(?:{x})$"), n) for p, x, n in NAMES]
KNOWN = re.compile(r"title|^name$|descri|url|link|^id$|id$|locations?|^city$|^state|region|address|latitude|longitude|image|logo|company|slug|path|label|text|html|summary|score|distance|featured|applied|apply|created|updated|modified|content|source|internal|search|translation|video|sort|order|token|hidden|zip|postal|geo|coordinates|distance|compliance|visibility|^ref$|adid|defaultjobad|creat|islisted|options|questions|disclaimer|legal|privacy|header|version|mailbox|photo|^job$|timestamp|template|(?:posted|creation)ts|^status$|schema|flag|display|count|offset|index", re.I)
DATE = re.compile(r"\d{4}-\d\d-\d\d"); MONEY = lambda v: float(v) if re.fullmatch(r"\d+(?:\.\d+)?", str(v or "")) and float(v) > 0 else None


def words(t): return set(re.findall(r"[a-zà-ÿ0-9]{2,}", re.sub(r"\((?:[mwfdxhi][/|, *]*)+\)|\b[mwfdhx](?:/[mwfdhx])+\b", " ", html.unescape(str(t or "")).lower())))


def same(a, b):
    a, b = words(a), words(b)
    return bool(a and b) and len(a & b) >= .6 * max(min(len(a), len(b)), .75 * max(len(a), len(b)))


def tokens(url):
    """The parts of an address that can be an id."""
    u = up.urlparse(up.unquote(str(url))); out = set()
    for x in re.split(r"[/?&=#;]+", u.path + "?" + u.query + "#" + u.fragment):
        if not re.search(r"\d", x) and not re.fullmatch(r"[A-Za-z0-9+]{12,}={0,2}", x): continue
        x = re.sub(r"\.html?$", "", x).lower(); out.add(x); out.update(re.findall(r"[0-9a-f]{8}-[0-9a-f-]{27}|(?<![0-9a-z])[a-z]{0,4}-?\d{3,}(?![0-9a-z])", x))
    return {x for x in out if 3 <= len(x) <= 80}


site = lambda url: ".".join(up.urlparse(url).netloc.lower().split(".")[-2:])


def postings(rows):
    """[(url, title)] -> id -> [(url, title)]"""
    d = C.defaultdict(list)
    for u, t in rows:
        for x in tokens(u): d[x].append((u, t))
    return {k: v for k, v in d.items() if len(v) <= 40}      # an id that stands in more addresses says nothing


def entries(x, group="", depth=0):
    """Every object of a list, with the heading it stands under."""
    if depth > 7: return
    if isinstance(x, list):
        for y in x:
            if isinstance(y, dict): yield y, group
            yield from entries(y, group, depth + 1)
    elif isinstance(x, dict):
        g = x.get("label") or x.get("name") if any(isinstance(v, list) and v and isinstance(v[0], dict) for v in x.values()) else ""
        for v in x.values():
            if isinstance(v, (list, dict)): yield from entries(v, g if isinstance(g, str) else group, depth + 1)


def owner(e, source, idx):
    """The posting this entry describes, or None."""
    e = {**e.get("response", {}), **e} if isinstance(e.get("response"), dict) else e; title = next((v for k, v in e.items() if TITLE.match(flat(k)) and isinstance(v, str) and len(v) > 2), None)
    if not title: return None
    ids = set()
    for k, v in e.items():
        if isinstance(v, (str, int)) and not isinstance(v, bool) and IDKEY.search(k):
            v = str(v).lower().strip(); ids |= tokens(v) if "/" in v else {v} if 3 <= len(v) <= 80 and re.search(r"\d", v) else set()
    hit = {}
    for i in ids:
        for u, t in idx.get(i, ()):
            if (len(i) >= 8 and re.search(r"[a-z-]", i) or site(u) == site(source)) and same(t, title): hit[u] = max(hit.get(u, 0), len(i))
    if len(hit) > 1:      # several customers of one system: the same tenant in both addresses
        s = {x for x in re.split(r"[/.?&=]+", source.lower()) if len(x) > 3}; near = {u: len(s & set(re.split(r"[/.?&=]+", u.lower()))) for u in hit}; best = max(near.values()); hit = {u: 1 for u in hit if near[u] == best}
    return next(iter(hit)) if len(hit) == 1 else None


SECTION = [("_requirements", re.compile(r"require|qualif|you (?:have|bring|are)|your (?:profile|skills|background)|what (?:you|we).{0,12}(?:bring|need|look|have)|must|nice to have|profil|anforderung|mitbring|bring(?:st|en)|voraussetz|skills|experience|who you are|about you", re.I)), ("_offer", re.compile(r"offer|benefit|perks|bieten|why (?:join|us|you)|what you.{0,6}get|vorteile", re.I)), ("_tasks", re.compile(r"responsib|you(?:'ll| will)|your (?:role|mission|tasks|job)|the role|aufgaben|tätig|what you.{0,8}do|duties|day to day|impact", re.I))]


def own_label(n):
    from .declared import RX
    return next((p for p, rx in RX if rx.match(n)), None)


def value(v):
    if isinstance(v, bool): return "yes" if v else ""
    if isinstance(v, dict): return value(v.get("label") or v.get("name") or v.get("value") or v.get("shortName") or v.get("text") or v.get("title") or "")
    if isinstance(v, list): return ", ".join(dict.fromkeys(x for x in map(value, v) if x))
    return strip(v)


def fields(e, group=""):
    """(facts {part: (value, evidence)}, names without a place)"""
    e = {**e.get("response", {}), **e} if isinstance(e.get("response"), dict) else e; got, new = {}, C.Counter()

    def add(p, v, k):
        if v and p not in got and not EMPTY.match(v): got[p] = (v, "list " + k)
    if isinstance(e.get("meta"), dict): e = {**e["meta"], **e}
    for k in ("metadata", "customField", "customFields", "custom_fields"):      # the employer's own fields: label and value
        for x in e.get(k) if isinstance(e.get(k), list) else ():
            if isinstance(x, dict):
                n, v = strip(x.get("name") or x.get("fieldLabel") or x.get("label")), value(x.get("value") if "value" in x else x.get("valueLabel")); p = own_label(n)
                if p and v and len(v) < 160: add(p, v, k + " " + n[:40])
                elif v and n: new[k + ":" + n[:50]] += 1
    for x in e.get("lists") if isinstance(e.get("lists"), list) else ():      # sections with a heading of the employer's own
        if isinstance(x, dict) and x.get("content"):
            p = next((q for q, rx in SECTION if rx.search(strip(x.get("text")))), None); t = "\n".join(y for y in map(strip, re.split(r"</?(?:li|p|br|div|ul)[^>]*>|\n", str(x["content"]))) if y)
            if p: got[p] = (((got[p][0] + "\n") if p in got else "") + t, "list section " + strip(x.get("text"))[:40]); got[p] = (got[p][0][:9000], got[p][1])
    w = [next((MONEY(v) for k, v in e.items() if flat(k) == x and MONEY(v)), None) for x in ("minhoursperweek", "maxhoursperweek")]
    if w[0] or w[1]: add("weekly", f"{w[0] or w[1]:g}" + (f"-{w[1]:g}" if w[0] and w[1] and w[0] != w[1] else ""), "hours per week")
    for k in ("salary", "salaryRange", "compensation"):
        x = e.get(k)
        if isinstance(x, dict):
            a, b = (next((MONEY(x[y]) for y in ys if MONEY(x.get(y))), None) for ys in (("min", "minimum", "minValue"), ("max", "maximum", "maxValue"))); c = value(x.get("currency") or x.get("currencyCode")); y = value(x.get("interval") or x.get("period") or x.get("type") or x.get("unit")).lower(); t = value(x.get("compensationTierSummary") or x.get("scrapeableCompensationSalarySummary"))
            if a or b: add("pay", f"{a or b:g}-{b or a:g} {c} per {y or 'year'}".replace("  ", " "), k)
            elif t: add("pay", t[:120], k)
    for k, v in e.items():
        f = flat(k); q = next(((p, n) for p, rx, n in NAMES if rx.match(f)), None)
        if f == "fulltime" and isinstance(v, bool): add("hours", "Full-time" if v else "Part-time", k); continue
        if q is None:
            if v not in (None, "", [], {}, False) and not KNOWN.search(k): new[k] += 1
            continue
        p, n = q; t = value(v)
        if p == "workplace" and t == "yes": t = {"onsite": "on site", "hybrid": "hybrid"}.get(f, "remote")
        if p in ("posted", "deadline", "start"): t = t[:10] if DATE.match(t) else t if re.search(r"\d{4}", t) and not t.isdigit() else ""
        if p in ("country", "openings") and t.isdigit() and p == "country" or p == "openings" and not t.isdigit(): continue
        if t.isdigit() and p in ("department", "contract", "hours", "function", "industry_stated", "audience", "education", "workplace"): continue      # a key of the system, not a name
        if len(t) <= n: add(p, t, k)
    low = {flat(k): v for k, v in e.items() if not isinstance(v, (dict, list))}
    a, b = (next((MONEY(v) for k, v in low.items() if re.search(rx, k) and re.search(r"salary|pay|comp|wage", k) and MONEY(v)), None) for rx in (r"min|from|low", r"max|to$|high"))
    cur = next((str(v) for k, v in low.items() if "currency" in k and v), ""); per = next((str(v).lower() for k, v in low.items() if re.search(r"(?:salary|pay|comp).*(?:period|interval|unit|frequency)", k) and v), "")
    if (a or b) and cur: got["pay"] = (f"{a or b:g}-{b or a:g} {cur} per {per or 'year'}", "list salary")
    if group and "department" not in got and 2 < len(group) < 80: got["department"] = (group, "list heading")
    return got, new


IDX = {}


def begin(idx):
    IDX.update(idx)


def read(job):
    """(source address, path) -> [(url, [(part, value, evidence)])], names without a place"""
    source, path = job; out, new, n = {}, C.Counter(), 0
    try:
        raw = gzip.open(path, "rb").read(40_000_000).decode("utf-8", "ignore").lstrip("\ufeff \n"); d = json.loads(raw)
        for e, g in entries(d):
            if len(e) < 3: continue
            u = owner(e, source, IDX)
            if u and u not in out:
                f, w = fields(e, g); new.update(site(source) + "." + k for k in w)
                if f: out[u] = [(p, v, ev) for p, (v, ev) in f.items()]
    except Exception as x:      # one odd answer must not stop the reading of all others; it is counted
        return source, [], C.Counter({"unreadable " + type(x).__name__: 1})
    return source, list(out.items()), new


SINGLE = re.compile(r"/wday/cxs/|recruitingCEJobRequisition|/robots\.txt|/api/v\d/accounts/[^/]+/jobs/", re.I)


def stored(raw_dir, done):
    """Stored JSON answers not read yet, newest first: sha256 -> (address, day)"""
    got = {}
    for f in sorted((os.path.join(raw_dir, "index", x) for x in os.listdir(os.path.join(raw_dir, "index")) if x.endswith(".jsonl")), reverse=True):
        with open(f, encoding="utf-8", errors="ignore") as g:
            for line in g:
                if '"sha256"' not in line or "json" not in line: continue
                try: r = json.loads(line)
                except ValueError: continue
                if r.get("status") == 200 and "json" in str(r.get("ct")) and r.get("bytes", 0) > 300 and not SINGLE.search(r["url"]) and r["sha256"] not in done: got.setdefault(r["sha256"], (r["url"], os.path.basename(f)[:10]))
    return got


def eures(data, urls):
    """The EURES lane stores its answers itself: contract, hours, occupation names, languages and region of every posting."""
    folder, got, short = os.path.join(data, "eures-lane"), {}, lambda u: u.split("?")[0]
    want = {short(u): u for u in urls if "europa.eu/eures" in u}
    if not os.path.isdir(folder): return got
    for f in sorted((os.path.join(folder, x) for x in os.listdir(folder) if x.endswith(".json.gz")), key=os.path.getmtime):
        try: jobs = json.load(gzip.open(f, "rt", encoding="utf-8")).get("jobs") or []
        except (OSError, ValueError, EOFError): continue
        for j in jobs:
            u, m = want.get(short(str(j.get("url")))), j.get("meta") or {}
            if not u: continue
            m = {k: v[0] if isinstance(v, list) and len(v) == 1 and k != "categories" else ", ".join(map(str, v)) if isinstance(v, list) and k != "categories" else v for k, v in m.items()}
            c = m.get("categories") or []; c = c if isinstance(c, list) else [c]
            facts = [("contract", {"directhire": "direct hire"}.get(m.get("contract"), m.get("contract"))), ("hours", {"fulltime": "Full-time", "parttime": "Part-time"}.get(m.get("schedule"), m.get("schedule"))), ("function", ", ".join(map(str, c)) if 0 < len(c) <= 6 else ""), ("openings", m.get("number_of_posts")), ("posting_language", m.get("languages")), ("posted", str(j.get("postedAt") or "")[:10]), ("nuts", m.get("nuts"))]
            got[u] = [(p, str(v)[:600], "EURES " + p) for p, v in facts if v not in (None, "", "None")]
    return got


def save(path, text, zipped=False):
    with (gzip.open if zipped else open)(path + ".tmp", "wt", encoding="utf-8") as g: g.writelines(text)
    os.replace(path + ".tmp", path)


def collect(raw_dir, data, out, rows, workers=3, say=print, part=20000):
    """Reads every stored list once. -> {url: [(part, value, evidence)]}, names without a place.
    State: lists.jsonl.gz, lists-done.json, written after every part, so an interrupted run goes on where it stopped. The newest answer wins."""
    import concurrent.futures as cf, contextlib
    state, done_file = os.path.join(out, "lists.jsonl.gz"), os.path.join(out, "lists-done.json"); facts, done, new = {}, set(), C.Counter()
    try:
        d = json.load(open(done_file, encoding="utf-8"))
        if d["rules"] == RULES:
            with gzip.open(state, "rt", encoding="utf-8") as g: facts = {r["url"]: {p: (v, e, t) for p, v, e, t in r["facts"]} for r in map(json.loads, g)}
            done, new = set(d["sha"]), C.Counter(d["new"])
    except (OSError, ValueError, KeyError, EOFError): facts, done, new = {}, set(), C.Counter()

    def put(u, f, day):
        x = facts.setdefault(u, {})
        for p, v, e in f:
            if p not in x or day > x[p][2]: x[p] = (v, e, day)

    def keep():
        save(state, (json.dumps({"url": u, "facts": [(p, *v) for p, v in f.items()]}, ensure_ascii=False) + "\n" for u, f in facts.items()), True)
        save(done_file, json.dumps({"rules": RULES, "sha": sorted(done), "new": dict(new.most_common(400))}))
    todo = list(stored(raw_dir, done).items()); say(f"lists: {len(done)} read before, {len(todo)} new", flush=True); begin(postings(rows))
    use_fork = workers > 1 and "fork" in multiprocessing.get_all_start_methods()
    with (cf.ProcessPoolExecutor(workers, mp_context=multiprocessing.get_context("fork")) if use_fork else contextlib.nullcontext()) as ex:      # fork: the workers inherit the index
        for k in range(0, len(todo), part):
            b = todo[k:k + part]
            items = [(u, os.path.join(raw_dir, "objects", h[:2], h + ".gz")) for h, (u, _) in b]
            res = ex.map(read, items, chunksize=20) if ex else map(read, items)
            for (h, (_, day)), (_, hits, w) in zip(b, res):
                new.update(w); done.add(h)
                for u, f in hits: put(u, f, day)
            keep(); say(f"lists: {min(k + part, len(todo))}/{len(todo)} read, {len(facts)} postings", flush=True)
    for u, f in eures(data, [u for u, _ in rows]).items(): put(u, f, "eures")
    keep()
    return {u: [(p, v, e) for p, (v, e, _) in f.items()] for u, f in facts.items()}, new
