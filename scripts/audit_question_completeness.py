#!/usr/bin/env python3
"""Structural editorial audit for Aprova360 question JSON files.

This tool does not judge medical, legal, or pedagogical correctness. A question is
marked COMPLETA only after an explicit human editorial approval is stored in
its JSON record under editorialReview.
"""
from __future__ import annotations

import argparse
import json
import re
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "public" / "data"
GENERIC = re.compile(
    r"^(?:a\s+)?alternativa\s+[A-E]\s+(?:está\s+)?correta\.?$|"
    r"^(?:gabarito|resposta)\s*[:\-]?\s*[A-E]\.?$",
    re.IGNORECASE,
)


def classify(question: dict) -> tuple[str, list[str]]:
    reasons: list[str] = []
    answer = question.get("gabarito")
    comment = str(question.get("comment") or "").strip()
    scorable = question.get("scorable", answer is not None)
    image_only = bool(question.get("imageOnly"))
    exception_reason = str(question.get("exceptionReason") or "").strip()
    review = question.get("editorialReview") or {}

    if scorable is not False and not answer:
        reasons.append("gabarito ausente para questão pontuável")
    if not comment:
        reasons.append("comentário ausente")
    if reasons:
        return "INCOMPLETA", reasons

    if scorable is False or image_only:
        documented = bool(exception_reason or question.get("gabaritoRaw") or image_only)
        if not documented:
            return "INCOMPLETA", ["exceção sem justificativa editorial documentada"]
        if review.get("status") == "approved" and review.get("reviewer") and review.get("reviewedAt"):
            return "EXCEÇÃO", ["exceção documentada e revisada"]
        return "REVISAR", ["exceção documentada, aguardando validação editorial"]

    if len(comment) < 60:
        reasons.append("comentário curto; verificar suficiência explicativa")
    if GENERIC.fullmatch(comment):
        reasons.append("comentário genérico sem justificativa técnica")
    if review.get("status") != "approved" or not review.get("reviewer") or not review.get("reviewedAt"):
        reasons.append("validação semântica humana ainda não registrada")

    if reasons:
        return "REVISAR", reasons
    return "COMPLETA", ["gabarito, comentário e aprovação editorial registrados"]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, help="Grava o relatório JSON neste caminho.")
    args = parser.parse_args()

    files = sorted(DATA.glob("*/aula-*.json"))
    report = {
        "generatedFrom": "public/data/*/aula-*.json",
        "files": len(files),
        "totalQuestions": 0,
        "summary": Counter(),
        "bySubject": defaultdict(Counter),
        "items": [],
        "limitations": [
            "A classificação estrutural não confirma a correção científica do gabarito.",
            "A suficiência técnica do comentário exige revisão humana e fonte verificável.",
            "COMPLETA exige editorialReview.status=approved, reviewer e reviewedAt.",
        ],
    }

    for file in files:
        try:
            payload = json.loads(file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            report["summary"]["JSON_INVALIDO"] += 1
            report["items"].append({"file": str(file.relative_to(ROOT)), "status": "JSON_INVALIDO", "reasons": [str(exc)]})
            continue

        subject = str(payload.get("subject") or file.parent.name)
        for question in payload.get("questions", []):
            status, reasons = classify(question)
            report["totalQuestions"] += 1
            report["summary"][status] += 1
            report["bySubject"][subject][status] += 1
            report["items"].append({
                "id": question.get("id"),
                "file": str(file.relative_to(ROOT)),
                "status": status,
                "reasons": reasons,
            })

    report["summary"] = dict(report["summary"])
    report["bySubject"] = {key: dict(value) for key, value in report["bySubject"].items()}
    rendered = json.dumps(report, ensure_ascii=False, indent=2)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(rendered + "\n", encoding="utf-8")

    print(f"Arquivos: {report['files']} | Questões: {report['totalQuestions']}")
    for status in ("COMPLETA", "REVISAR", "INCOMPLETA", "EXCEÇÃO", "JSON_INVALIDO"):
        print(f"{status}: {report['summary'].get(status, 0)}")
    print("A classificação não substitui a revisão científica/editorial humana.")
    return 1 if report["summary"].get("JSON_INVALIDO", 0) else 0


if __name__ == "__main__":
    raise SystemExit(main())
