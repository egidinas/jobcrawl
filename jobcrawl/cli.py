"""Command line entry point: `jobcrawl <command> --profile <dir> ...`. Every command prints what it wrote and exits 2 on a usage or profile error."""
import argparse
import os
import sys

from jobcrawl.profile import ProfileError, load_profile

COMMANDS = {
    "build": "write the board files (jobs-index, description shards, jobs.json) from a catalog",
    "embed": "embed the roles (and the companies, when the profile names a catalogue) into the vectors folder (needs the embed extra)",
    "publish": "build the match files (keyword index, prefs, neighbours) and config.json for the web app",
    "neighbours": "build the neighbour lists into the vectors folder, so publish can copy them on a machine without numpy",
    "map": "build the atlas layout from the vectors (needs the map extra)",
    "traces": "record each role's first and last seen time, the weekly trends and the atlas timeline (into --traces, default the vectors folder; needs numpy)",
    "company-network": "build the company nearest-neighbor graph and community clusters from company vectors",
    "functions": "assign every role its function (family.function), a second one for hybrids, its domain and its level (--fit: fit the model first; needs numpy)",
    "companies": "classify every catalogue company: its type (what it does), domain, stage and what it hires for (--fit: fit the model first; needs numpy)",
    "ne-detail": "build per-country detail files (admin-0 + admin-1 at Natural Earth 10m), the light world file and the point-in-country file from the NE zips (needs numpy)",
    "geomap": "build the geographic cartogram (areas swollen to their share of the roles, per scope) into the vectors folder (needs numpy)",
}


def default_vectors(site):
    """The vectors folder next to the site folder: SITE/../vectors (kept out of the published folder)."""
    return os.path.join(os.path.dirname(os.path.abspath(site.rstrip(os.sep))), "vectors")


def build_parser():
    parser = argparse.ArgumentParser(prog="jobcrawl", description="Crawl, classify and explore public job boards. Profiles define the field.")
    sub = parser.add_subparsers(dest="command", metavar="command")
    for name, text in COMMANDS.items():
        sp = sub.add_parser(name, help=text, description=text)
        if name == "build":
            sp.add_argument("--profile", metavar="DIR", required=True, help="profile folder (profiles/schema.md)")
            sp.add_argument("--catalog", metavar="FILE", required=True, help="catalog.json written by the crawler")
            sp.add_argument("--out", metavar="DIR", required=True, help="site folder to write")
            sp.add_argument("--excerpt", type=int, metavar="N", help="cut descriptions to N characters (default: full text)")
        if name == "embed":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (jobs-index.json, jobs-desc-XX.json)")
            sp.add_argument("--model-dir", metavar="DIR", help="required unless --sample: model folder from scripts/fetch_model.py (default layout: models/eg2)")
            sp.add_argument("--profile", metavar="DIR", help="profile folder: embed.* and companies_catalogue (schema defaults without it)")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors)")
            sp.add_argument("--only-missing", action="store_true", help="embed only the roles that have no vector yet")
            sp.add_argument("--threads", type=int, default=4, metavar="N", help="onnxruntime threads (default 4)")
            sp.add_argument("--sample", type=int, metavar="N", help="print N roles with their work text and stop (no model needed)")
        if name == "publish":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (from jobcrawl build)")
            sp.add_argument("--profile", metavar="DIR", required=True, help="profile folder")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors)")
            sp.add_argument("--text-from", metavar="DIR", help="build with the full descriptions of this site folder (its x), when SITE holds excerpts (demo)")
            sp.add_argument("--traces", metavar="DIR", help="copy the trends and the timeline from this folder (jobcrawl traces --traces; default: the vectors folder)")
        if name == "neighbours":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (from jobcrawl build)")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors); role-nb.bin and role-graph.json go there")
        if name == "map":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (from jobcrawl build)")
            sp.add_argument("--profile", metavar="DIR", required=True, help="profile folder (map.*, scopes, labels_file)")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors)")
            sp.add_argument("--labels-only", action="store_true", help="apply the profile's group names to the layout already built")
            sp.add_argument("--companies-only", action="store_true", help="rebuild only the companies section of the layout already built (roles and scopes stay as they are)")
        if name == "functions":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (from jobcrawl build)")
            sp.add_argument("--profile", metavar="DIR", required=True, help="profile folder (functions_file, domains, levels)")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors)")
            sp.add_argument("--fit", action="store_true", help="fit the model again (with a map rebuild), seeded from the last assignment")
        if name == "companies":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (from jobcrawl build)")
            sp.add_argument("--profile", metavar="DIR", required=True, help="profile folder (company_types_file, companies_catalogue, domains)")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors)")
            sp.add_argument("--fit", action="store_true", help="fit the model again, seeded from the last assignment")
        if name == "geomap":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (from jobcrawl build)")
            sp.add_argument("--profile", metavar="DIR", help="profile folder (its scopes; without it the worldwide scope only)")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors); geo-map.json goes there")
            sp.add_argument("--companies", metavar="FILE", help="companies catalogue (companies[].coordinates): their points go on the map")
            sp.add_argument("--cache", metavar="DIR", help="folder for the Natural Earth files (default: VECTORS/.geo-cache)")
            sp.add_argument("--role-sites", metavar="FILE", help="role-sites.json of the site resolver (Atlas): roles pinned at their employer's site, with precision")
            sp.add_argument("--ne-countries", metavar="FILE", help="country check of the place file on Natural Earth 10m admin-0 (ne_10m_admin_0_countries.zip or admin0_pip.json from ne-detail) instead of the world file")
        if name == "ne-detail":
            sp.add_argument("--src", metavar="DIR", required=True, help="folder with ne_10m_admin_0_countries.zip, ne_10m_admin_1_states_provinces.zip (and ne_10m_land.zip)")
            sp.add_argument("--out", metavar="DIR", required=True, help="new or empty folder to write (never a tracked data folder)")
            sp.add_argument("--land", action="store_true", help="also write land.json (the 10m land mask, simplified)")
        if name == "traces":
            sp.add_argument("--site", metavar="DIR", required=True, help="site folder (from jobcrawl build)")
            sp.add_argument("--profile", metavar="DIR", help="profile folder (scope, field and level order; without it the board's order)")
            sp.add_argument("--vectors", metavar="DIR", help="vectors folder (default: SITE/../vectors)")
            sp.add_argument("--traces", metavar="DIR", help="folder for role-traces.*, role-trends.json and the timeline (default: the vectors folder)")
            sp.add_argument("--date", metavar="TIME", help="the run time, UTC: YYYY-MM-DD or YYYY-MM-DDTHH:MM (default: now)")
        if name == "company-network":
            sp.add_argument("--vectors", metavar="DIR", required=True, help="vectors folder holding company-vec.bin and company-vec.json")
            sp.add_argument("--catalogue", metavar="FILE", required=True, help="companies catalogue JSON")
            sp.add_argument("--out", metavar="DIR", help="output folder (default: same as --vectors)")
    return parser


def cmd_build(args):
    from jobcrawl import board
    if args.excerpt is not None and args.excerpt < 1:
        print("jobcrawl build: --excerpt needs a number of characters, 1 or more", file=sys.stderr)
        return 2
    try:
        profile = load_profile(args.profile)
    except ProfileError as e:
        print(f"jobcrawl build: {e}", file=sys.stderr)
        return 2
    except OSError as e:
        print(f"jobcrawl build: cannot read the profile: {e}", file=sys.stderr)
        return 2
    if not os.path.exists(args.catalog):
        print(f"jobcrawl build: catalog not found: {args.catalog} (run the crawler first)", file=sys.stderr)
        return 2
    try:
        counts = board.build(profile, args.catalog, args.out, args.excerpt)
    except (board.BoardError, OSError) as e:
        print(f"jobcrawl build: {e}", file=sys.stderr)
        return 2
    print(f"jobcrawl build: {counts['roles']} roles, {counts['shards']} description shards, feed of {counts['feed']} -> {args.out}"
          + (f"; WARNING {counts['held']} role(s) held back for a shared id" if counts.get('held') else ''))
    return 0


def _usage_error(command, e):
    print(f"jobcrawl {command}: {e}", file=sys.stderr)
    return 2


def _check_site(command, site):
    if not os.path.exists(os.path.join(site, "jobs-index.json")):
        return _usage_error(command, f"no jobs-index.json in {site} (run jobcrawl build first)")
    return None


def cmd_embed(args):
    from jobcrawl.embed import roles
    if err := _check_site("embed", args.site):
        return err
    if args.sample is not None:
        if args.sample < 1:
            return _usage_error("embed", "--sample must be positive")
        try:
            roles.sample(args.site, args.sample)
        except (ValueError, OSError) as e:
            return _usage_error("embed", e)
        return 0
    if not args.model_dir:
        return _usage_error("embed", "--model-dir is required unless using --sample")
    try:
        profile = load_profile(args.profile) if args.profile else None
    except (ProfileError, OSError) as e:
        return _usage_error("embed", e)
    vectors = args.vectors or default_vectors(args.site)
    if not os.path.isdir(args.model_dir):
        return _usage_error("embed", f"model folder not found: {args.model_dir} (run scripts/fetch_model.py)")
    try:
        n = roles.embed_roles(args.site, profile, args.model_dir, vectors, only_missing=args.only_missing, threads=args.threads)
        print(f"jobcrawl embed: {n} role vectors -> {vectors}")
        if profile is not None and profile.get("companies_catalogue"):
            from jobcrawl.embed import companies
            m = companies.embed_companies(profile, args.model_dir, vectors, threads=args.threads)
            print(f"jobcrawl embed: {m} company vectors -> {vectors}")
    except ImportError as e:
        return _usage_error("embed", f"{e}. The embed step needs the embed extra: pip install -r requirements-embed.txt")
    except (roles.RoleVectorError, ValueError, OSError) as e:
        return _usage_error("embed", e)
    return 0


def cmd_publish(args):
    from jobcrawl.index import publish
    if err := _check_site("publish", args.site):
        return err
    try:
        profile = load_profile(args.profile)
    except (ProfileError, OSError) as e:
        return _usage_error("publish", e)
    vectors = args.vectors or default_vectors(args.site)
    try:
        files = publish.publish(args.site, profile, vectors, text_from=args.text_from, traces=args.traces)
    except ImportError as e:
        return _usage_error("publish", f"{e}. Publishing with vectors needs numpy: pip install -r requirements-embed.txt")
    except (publish.PublishError, ValueError, OSError) as e:
        return _usage_error("publish", e)
    print(f"jobcrawl publish: {len(files)} files in {args.site}:")
    for f in files:
        print(f"  {f:<28} {os.path.getsize(os.path.join(args.site, f)) / 1e6:8.3f} MB")
    return 0


def cmd_neighbours(args):
    from jobcrawl.index import neighbours
    if err := _check_site("neighbours", args.site):
        return err
    vectors = args.vectors or default_vectors(args.site)
    try:
        neighbours.build(args.site, vectors, vectors)
    except ImportError as e:
        return _usage_error("neighbours", f"{e}. The neighbours need numpy: pip install -r requirements-embed.txt")
    except (ValueError, OSError) as e:
        return _usage_error("neighbours", e)
    return 0


def cmd_map(args):
    from jobcrawl.map import atlas
    if err := _check_site("map", args.site):
        return err
    try:
        profile = load_profile(args.profile)
    except (ProfileError, OSError) as e:
        return _usage_error("map", e)
    vectors = args.vectors or default_vectors(args.site)
    try:
        if args.labels_only and args.companies_only:
            return _usage_error("map", "--labels-only and --companies-only do not go together")
        if args.labels_only:
            atlas.labels_only(vectors, profile)
        elif args.companies_only:
            atlas.companies_only(args.site, vectors, profile)
        else:
            atlas.build(args.site, vectors, profile)
    except ImportError as e:
        return _usage_error("map", f"{e}. The map needs the map extra: pip install -r requirements-map.txt")
    except (atlas.MapError, OSError, ValueError) as e:
        return _usage_error("map", e)
    return 0


def cmd_functions(args):
    from jobcrawl.classify import functions
    if err := _check_site("functions", args.site):
        return err
    try:
        profile = load_profile(args.profile)
    except (ProfileError, OSError) as e:
        return _usage_error("functions", e)
    try:
        functions.run(args.site, args.vectors or default_vectors(args.site), profile, refit=args.fit)
    except (functions.FunctionsError, OSError, ValueError) as e:
        return _usage_error("functions", e)
    return 0


def cmd_companies(args):
    from jobcrawl.classify import companies
    if err := _check_site("companies", args.site):
        return err
    try:
        profile = load_profile(args.profile)
    except (ProfileError, OSError) as e:
        return _usage_error("companies", e)
    try:
        companies.run(args.site, args.vectors or default_vectors(args.site), profile, refit=args.fit)
    except (companies.CompaniesError, OSError, ValueError) as e:
        return _usage_error("companies", e)
    return 0


def cmd_ne_detail(args):
    from jobcrawl.map import ne_detail
    try:
        ne_detail.run(args.src, args.out, land=args.land)
    except (ne_detail.NEError, OSError, ValueError) as e:
        return _usage_error("ne-detail", e)
    return 0


def cmd_geomap(args):
    from jobcrawl.map import geomap
    if err := _check_site("geomap", args.site):
        return err
    try:
        profile = load_profile(args.profile) if args.profile else None
    except (ProfileError, OSError) as e:
        return _usage_error("geomap", e)
    vectors = args.vectors or default_vectors(args.site)
    try:
        geomap.build(args.site, profile, vectors, companies=args.companies, cache=args.cache, role_sites=getattr(args, 'role_sites', None), ne_countries=getattr(args, 'ne_countries', None))
    except (geomap.GeoMapError, OSError, ValueError) as e:
        return _usage_error("geomap", e)
    except ImportError as e:
        return _usage_error("geomap", f"{e}. The cartogram needs numpy: pip install -r requirements-embed.txt")
    return 0


def cmd_traces(args):
    from jobcrawl.index import traces
    if err := _check_site("traces", args.site):
        return err
    try:
        profile = load_profile(args.profile) if args.profile else None
    except (ProfileError, OSError) as e:
        return _usage_error("traces", e)
    vectors = args.vectors or default_vectors(args.site)
    try:
        traces.build(args.site, vectors, args.date, profile, traces=args.traces)
    except ImportError as e:
        return _usage_error("traces", f"{e}. The traces need numpy: pip install -r requirements-embed.txt")
    except (traces.TraceError, ValueError, OSError) as e:
        return _usage_error("traces", e)
    return 0


def cmd_company_network(args):
    from jobcrawl.index import company_network
    out = args.out or args.vectors
    try:
        company_network.build(vectors=args.vectors, catalogue=args.catalogue, out=out)
    except ImportError as e:
        return _usage_error("company-network", f"{e}. The company network needs the map extra: pip install -r requirements-map.txt")
    except (OSError, ValueError) as e:
        return _usage_error("company-network", e)
    return 0


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if not args.command:
        parser.print_help()
        return 2
    handlers = {"build": cmd_build, "embed": cmd_embed, "publish": cmd_publish, "neighbours": cmd_neighbours, "map": cmd_map, "functions": cmd_functions, "companies": cmd_companies, "traces": cmd_traces, "company-network": cmd_company_network,
                "geomap": cmd_geomap, "ne-detail": cmd_ne_detail}
    return handlers[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
