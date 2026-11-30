#!/usr/bin/env python3
"""Rebuild the derived indexes that depend only on the node records.

No network, no docs clone, no package download: it reads `knowledge-base/nodes/**/*.json` and
rewrites `indexes/triggers.json` (and, with --all, `indexes/nodes.jsonl`).

Use it when a record changed and an index must follow. A full rebuild
(`build_kb.py` + `enrich_kb.py`) also pulls whatever the n8n docs say *today*, which is a
different and much larger change.

    python3 tools/rebuild_indexes.py
    python3 tools/rebuild_indexes.py --all
"""
import argparse
import glob
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
from build_kb import write_credentials_index  # noqa: E402
from enrich_kb import write_trigger_index  # noqa: E402


def load_records(kb):
    files = sorted(glob.glob(os.path.join(kb, "nodes", "*", "*.json")))
    return {os.path.basename(f)[:-5]: json.load(open(f, encoding="utf-8")) for f in files}


def main():
    ap = argparse.ArgumentParser(description="Rebuild derived indexes from the node records.")
    ap.add_argument("--kb", default=os.path.join(ROOT, "knowledge-base"))
    ap.add_argument("--all", action="store_true", help="also rewrite indexes/nodes.jsonl")
    args = ap.parse_args()

    recs = load_records(args.kb)
    if not recs:
        raise SystemExit(f"no records found under {args.kb}/nodes")

    today = __import__("time").strftime("%Y-%m-%d")
    n = write_trigger_index(args.kb, recs, today)
    print(f"triggers.json: {n} nodes")

    cred_files = sorted(glob.glob(os.path.join(args.kb, "credentials", "*.json")))
    creds = [(json.load(open(f, encoding="utf-8")), None) for f in cred_files]
    n_cred = write_credentials_index(args.kb, creds, today)
    print(f"credentials.json: {n_cred} types")

    if args.all:
        path = os.path.join(args.kb, "indexes", "nodes.jsonl")
        with open(path, "w", encoding="utf-8") as fh:
            for r in sorted(recs.values(), key=lambda x: x["id"]):
                fh.write(json.dumps({
                    "id": r["id"], "type": r.get("workflow_type"), "name": r["name"],
                    "category": r["category"], "trigger": r.get("is_trigger"),
                    "ai_tool": r.get("is_ai_tool"), "tv": r.get("type_version"),
                    "cred": r.get("credential_types") or (
                        [r["credentials"]["name"]] if r.get("credentials") else []),
                    "ops": [f"{o['resource']}/{o['operation']}" if o.get("resource") else o["operation"]
                            for o in r.get("operations", [])][:60],
                    "desc": r.get("description"), "doc": r.get("doc_url"),
                }, ensure_ascii=False) + "\n")
        print(f"nodes.jsonl: {len(recs)} rows")


if __name__ == "__main__":
    main()
