#!/usr/bin/env python3
"""Find only questions explicitly marked as having an unavailable/unfound answer.

This is intentionally narrow: it does not audit all explanations, infer answers,
or flag every non-scorable question.
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "public" / "data"
MARKER = re.compile(
    r"não\s+(?:foi\s+)?(?:explicitad[oa]|encontrad[oa]|localizad[oa])|"
    r"resposta\s+(?:não\s+)?encontrad[oa]|"
    r"gabarito\s+(?:não\s+)?(?:encontrad[oa]|localizad[oa]|disponível)",
    re.IGNORECASE,
)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    unresolved = []
    invalid = []
    files = sorted(DATA.glob("*/aula-*.json"))
    for file in files:
        try:
            payload = json.loads(file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            invalid.append({"file": str(file.relative_to(ROOT)), "error": str(exc)})
            continue

        for q in payload.get("questions", []):
            raw = str(q.get("gabaritoRaw") or "")
            note = str(q.get("gabaritoNote") or "")
            marker = MARKER.search(raw) or MARKER.search(note)
            if marker:
                unresolved.append({
                    "id": q.get("id"),
                    "file": str(file.relative_to(ROOT)),
                    "gabarito": q.get("gabarito"),
                    "marker": marker.group(0),
                })

    report = {
        "scope": "Somente marcadores explícitos de resposta não encontrada/não explicitada.",
        "filesScanned": len(files),
        "unresolvedMarkers": len(unresolved),
        "invalidJsonFiles": invalid,
        "items": unresolved,
    }
    rendered = json.dumps(report, ensure_ascii=False, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered + "\n", encoding="utf-8")

    print(f"Arquivos examinados: {len(files)}")
    print(f"Marcadores explícitos pendentes: {len(unresolved)}")
    print(f"Arquivos JSON inválidos: {len(invalid)}")
    for item in unresolved:
        print(f"- {item['id']} ({item['file']}): {item['marker']}")
    return 1 if unresolved or invalid else 0


if __name__ == "__main__":
    raise SystemExit(main())
