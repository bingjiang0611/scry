#!/usr/bin/env python3
"""Validate the Software Craft Glossary repository structure."""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REQUIRED_FILES = [
    "SKILL.md",
    "README.md",
    "LICENSE",
    "terms/README.md",
    "references/seed-12-words.md",
    "references/term-template.md",
    "references/sources-and-influences.md",
    "assets/hero.svg",
    "assets/devin-logo.png",
]
REQUIRED_FIELDS = [
    "**Meaning.**",
    "**Use.**",
    "**Ask.**",
    "**Moves.**",
    "**Verify.**",
    "**Adjacent.**",
]
LINK_RE = re.compile(r"(?<!!)\[[^\]]+\]\(([^)]+)\)")
IMG_SRC_RE = re.compile(r"<img\s+[^>]*src=[\"']([^\"']+)[\"']", re.IGNORECASE)


def rel(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def error(errors: list[str], message: str) -> None:
    errors.append(message)


def term_files() -> list[Path]:
    term_root = ROOT / "terms"
    return sorted(
        p for p in term_root.rglob("*.md") if p.is_file() and p.name != "README.md"
    )


def validate_skill(errors: list[str]) -> None:
    skill = ROOT / "SKILL.md"
    if not skill.is_file():
        return
    text = skill.read_text(encoding="utf-8")
    if not text.startswith("---\n"):
        error(errors, "SKILL.md must start with YAML frontmatter")
        return
    end = text.find("\n---", 4)
    if end == -1:
        error(errors, "SKILL.md frontmatter is not closed")
        return
    frontmatter = text[4:end]
    for key in ("name:", "description:", "argument-hint:", "triggers:"):
        if key not in frontmatter:
            error(errors, f"SKILL.md frontmatter is missing {key}")
    if "name: software-craft-glossary" not in frontmatter:
        error(errors, "SKILL.md skill name must be software-craft-glossary")


def validate_terms(errors: list[str]) -> tuple[int, int, list[Path]]:
    files = term_files()
    if not files:
        error(errors, "No glossary term files found")
        return 0, 0, []

    total = 0
    seen: dict[str, str] = {}
    for path in files:
        text = path.read_text(encoding="utf-8")
        headings = list(re.finditer(r"(?m)^###\s+(.+?)\s*$", text))
        if not headings:
            error(errors, f"{rel(path)} contains no term entries")
            continue

        for index, match in enumerate(headings):
            total += 1
            name = match.group(1).strip()
            key = name.casefold()
            if key in seen:
                error(errors, f"Duplicate term {name!r} in {rel(path)} and {seen[key]}")
            else:
                seen[key] = rel(path)

            end = headings[index + 1].start() if index + 1 < len(headings) else len(text)
            body = text[match.end() : end]
            for field in REQUIRED_FIELDS:
                if field not in body:
                    error(errors, f"{rel(path)} :: {name} is missing {field}")
    return total, len(files), files


def validate_lf_line_endings(errors: list[str]) -> int:
    markdown_files = sorted((ROOT / "terms").rglob("*.md"))
    for path in markdown_files:
        data = path.read_bytes()
        if b"\r" in data:
            error(errors, f"{rel(path)} must use LF line endings, not CR/CRLF")
    return len(markdown_files)


def validate_index_and_counts(
    errors: list[str], term_count: int, file_count: int, files: list[Path]
) -> int:
    term_root = ROOT / "terms"
    references_checked = 0

    skill_path = ROOT / "SKILL.md"
    index_path = term_root / "README.md"
    readme_path = ROOT / "README.md"
    skill_text = skill_path.read_text(encoding="utf-8") if skill_path.is_file() else ""
    index_text = index_path.read_text(encoding="utf-8") if index_path.is_file() else ""
    readme_text = readme_path.read_text(encoding="utf-8") if readme_path.is_file() else ""

    for path in files:
        repo_path = rel(path)
        index_path_text = path.relative_to(term_root).as_posix()
        if repo_path not in skill_text:
            error(errors, f"SKILL.md does not reference {repo_path}")
        if index_path_text not in index_text:
            error(errors, f"terms/README.md does not reference {index_path_text}")
        if repo_path not in readme_text:
            error(errors, f"README.md does not reference {repo_path}")
        references_checked += 3

    if index_path.is_file():
        index_counts = re.search(
            r"\*\*(\d+) terms across (\d+) section files\*\*", index_text
        )
        if not index_counts:
            error(errors, "terms/README.md is missing its term/file count summary")
        else:
            indexed_terms, indexed_files = map(int, index_counts.groups())
            if indexed_terms != term_count:
                error(
                    errors,
                    f"terms/README.md says {indexed_terms} terms but validator counted {term_count}",
                )
            if indexed_files != file_count:
                error(
                    errors,
                    f"terms/README.md says {indexed_files} term files but validator counted {file_count}",
                )

    if readme_path.is_file():
        badge = re.search(r"badge/terms-(\d+)-", readme_text)
        if not badge:
            error(errors, "README.md is missing its terms-count badge")
        elif int(badge.group(1)) != term_count:
            error(
                errors,
                f"README.md badge says {badge.group(1)} terms but validator counted {term_count}",
            )

        prose = re.search(
            r"lexicon of \*\*(\d+) named [^*\n]+concepts\*\*", readme_text
        )
        if not prose:
            error(errors, "README.md is missing its prose term count")
        elif int(prose.group(1)) != term_count:
            error(
                errors,
                f"README.md prose says {prose.group(1)} terms but validator counted {term_count}",
            )

    return references_checked


def validate_markdown_links(errors: list[str]) -> int:
    checked = 0
    for path in sorted(ROOT.rglob("*.md")):
        if ".git" in path.parts or ".ai" in path.parts:
            continue
        text = path.read_text(encoding="utf-8")
        for match in LINK_RE.finditer(text):
            target = match.group(1).strip()
            if not target or target.startswith(("http://", "https://", "mailto:", "#")):
                continue
            target = target.split("#", 1)[0]
            if not target:
                continue
            checked += 1
            resolved = (path.parent / target).resolve()
            try:
                resolved.relative_to(ROOT)
            except ValueError:
                error(errors, f"{rel(path)} links outside repository: {target}")
                continue
            if not resolved.exists():
                error(errors, f"{rel(path)} has broken local link: {target}")
    return checked


def validate_readme_assets(errors: list[str]) -> int:
    readme = ROOT / "README.md"
    if not readme.is_file():
        return 0
    checked = 0
    text = readme.read_text(encoding="utf-8")
    for src in IMG_SRC_RE.findall(text):
        if src.startswith(("http://", "https://")):
            continue
        checked += 1
        if not (ROOT / src).is_file():
            error(errors, f"README.md references missing asset: {src}")
    return checked


def main() -> int:
    errors: list[str] = []

    for required in REQUIRED_FILES:
        if not (ROOT / required).exists():
            error(errors, f"Missing required file: {required}")

    validate_skill(errors)
    term_count, file_count, files = validate_terms(errors)
    lf_count = validate_lf_line_endings(errors)
    reference_count = validate_index_and_counts(errors, term_count, file_count, files)
    link_count = validate_markdown_links(errors)
    asset_count = validate_readme_assets(errors)

    print(f"term files: {file_count}")
    print(f"terms: {term_count}")
    print(f"term markdown files checked for LF endings: {lf_count}")
    print(f"index references checked: {reference_count}")
    print(f"local markdown links checked: {link_count}")
    print(f"local README assets checked: {asset_count}")

    if errors:
        print("\nValidation failed:", file=sys.stderr)
        for item in errors:
            print(f"- {item}", file=sys.stderr)
        return 1

    print("validation passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
