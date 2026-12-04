"""Lakelink Fiber brand grep (P5-BRAND-GREP-ALLOWLIST, D-024).

Scans the network-scenario-twin working tree (excluding .git and node_modules)
for real-company names. The term list is NOT stored here: it is read at run
time from the is_ext RLIKE deny-list of UC function
cdm_tmforum.network_scenario_twin.policy_check, keeping only company terms
(role words such as ceo/cto/executive are dropped).

D-024 allowed locations (matched by file + marker, never whole files):
  1. src/ml/<assistant notebook> (nst_copilot / nst_splice): the single line
     containing the `is_ext` marker or the policy_check `RLIKE '(` deny-list.
  2. src/gen/generate_twin: the `DENY = [` list, from the marker line through
     the line that closes the list with `]`.
Any other match fails. Run on serverless:  exec(open(<this file>).read())
Exit status: prints PASS/FAIL and the count of matches outside the allow-list.
"""
import base64
import re
from databricks.sdk import WorkspaceClient
from databricks.sdk.service.workspace import ExportFormat, ObjectType

ROOT = "/Users/stephen.hage@databricks.com/network-scenario-twin"
FUNC = "cdm_tmforum.network_scenario_twin.policy_check"
ROLE_WORDS = {"ceo", "cto", "cfo", "coo", "executive", "chief executive"}
ASSISTANT_NB = {"src/ml/nst_copilot", "src/ml/nst_splice"}
GEN_NB = "src/gen/generate_twin"


def load_brand_regex():
    rows = spark.sql(f"DESCRIBE FUNCTION EXTENDED {FUNC}").collect()  # noqa: F821
    body = "\n".join(r[0] for r in rows)
    lists = re.findall(r"RLIKE\s+'\(([^']+)\)'", body)
    terms = []
    for lst in lists:
        alts = [a.strip() for a in lst.split("|")]
        # the company deny-list is the RLIKE list with the most non-role terms
        comp = [a for a in alts if a.lower() not in ROLE_WORDS and not re.search(r"[\\\[\]^$]", a)]
        if len(comp) > len(terms):
            terms = comp
    if not terms:
        raise RuntimeError("Could not read company deny-list from policy_check")
    pat = r"(?<![A-Za-z0-9])(" + "|".join(re.escape(t) for t in terms) + r")(?![A-Za-z0-9])"
    return re.compile(pat, re.I), len(terms)


def list_files(w, path, out):
    for o in w.workspace.list(path):
        if o.path.endswith("/.git") or "/node_modules" in o.path:
            continue
        if o.object_type == ObjectType.DIRECTORY:
            list_files(w, o.path, out)
        elif o.object_type in (ObjectType.NOTEBOOK, ObjectType.FILE):
            out.append(o.path)
    return out


def allowed_lines(rel, lines):
    allow = set()
    if rel in ASSISTANT_NB:
        for i, ln in enumerate(lines, 1):
            if "is_ext" in ln or ("RLIKE '(" in ln and "p_message" in ln):
                allow.add(i)
    if rel == GEN_NB:
        inside = False
        for i, ln in enumerate(lines, 1):
            if re.search(r"\bDENY\s*=\s*\[", ln):
                inside = True
            if inside:
                allow.add(i)
                tail = ln.split("[", 1)[-1] if re.search(r"\bDENY\s*=\s*\[", ln) else ln
                if "]" in tail:
                    inside = False
    return allow


def run():
    w = WorkspaceClient()
    rx, n_terms = load_brand_regex()
    files = list_files(w, ROOT, [])
    allowed, failing = 0, []
    for p in files:
        rel = p[len(ROOT) + 1:]
        txt = base64.b64decode(w.workspace.export(p, format=ExportFormat.SOURCE).content).decode("utf-8", "replace")
        lines = txt.splitlines()
        allow = allowed_lines(rel, lines)
        for i, ln in enumerate(lines, 1):
            n = len(rx.findall(ln))
            if not n:
                continue
            if i in allow:
                allowed += n
            else:
                failing.append((rel, i, n))
    print(f"terms={n_terms} files_scanned={len(files)} allowed_matches={allowed} failing_matches={sum(f[2] for f in failing)} failing_lines={len(failing)}")
    for rel, i, n in failing:
        print(f"FAIL {rel}:{i} ({n} match(es))")  # location only; never echo the matched text
    print("PASS" if not failing else "FAIL")
    return failing


failing = run()
