#!/usr/bin/env python3
"""Wait for review-kit's PR review comment on the current head, or verify it was handled."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time

REVIEW_MARKER = "<!-- review-kit:pr-review -->"
LABELS_MARKER = re.compile(r"^<!-- review-kit:labels commit=([0-9a-f]{40}) -->")
FINDING_LINE = re.compile(
    r"^(?:- \*\*\[[^]]+\]|"
    r"\d+[.)]\s+(?:\*\*)?\[(?:IMPORTANT|NIT|PRE_EXISTING|CRITICAL|HIGH|MEDIUM|LOW)\])"
)
FINDING_ID = re.compile(r"· `([A-Za-z0-9_]+)` ·")
TEMPLATE_SECTION = re.compile(r"<details><summary>处理完后请回填结果.*?</details>", re.S)
TEMPLATE_ID = re.compile(r"^- ([A-Za-z0-9_]+):", re.M)
TEMPLATE_FULL_SHA = re.compile(r"<!-- review-kit:labels commit=([0-9a-f]{40}) -->")
REVIEW_COMMIT = re.compile(r"^commit `([0-9a-f]{7,40})`", re.M)
CLEAN_REVIEW = re.compile(r"本次改动未发现需要报告的代码缺陷。")
DISPOSITION_LINE = re.compile(
    r"^- ([A-Za-z0-9_]+): (fixed|wrong|intentional|harmless|harmful)(?=\s|$)(.*)$"
)
FIXED_SHA = re.compile(
    r"^(?:\s|—|–|-|:)+`?([0-9a-f]{7,40})`?(?=$|[\s,.;:])"
)
PLACEHOLDER_FIELD = re.compile(r"^<[^<>]+>$")
LOGIN = re.compile(r"^[A-Za-z0-9-]+$")


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="wait-pr-review.sh")
    parser.add_argument("pr", type=int)
    parser.add_argument("repo_pos", nargs="?")
    parser.add_argument("--repo")
    parser.add_argument("--author")
    parser.add_argument("--reviewer")
    parser.add_argument("--responder")
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--interval", type=int, default=15)
    parser.add_argument("--verify", action="store_true")
    args = parser.parse_args(argv)
    if args.timeout < 0 or args.interval < 0:
        parser.error("--timeout and --interval must be non-negative")
    args.repo = args.repo or args.repo_pos or "bingjiang0611/scry"
    if "/" not in args.repo:
        parser.error("repository must be OWNER/REPO")
    default_author = args.author or args.repo.split("/", 1)[0]
    args.reviewer = args.reviewer or default_author
    args.responder = args.responder or default_author
    if not LOGIN.match(args.reviewer):
        parser.error("reviewer must be a GitHub login")
    if not LOGIN.match(args.responder):
        parser.error("responder must be a GitHub login")
    return args


def fetch_snapshot(pr: int, repo: str, timeout_s: float = 25.0) -> tuple[str, list[dict]] | None:
    try:
        proc = subprocess.run(
            ["gh", "pr", "view", str(pr), "--repo", repo, "--json", "headRefOid,comments"],
            capture_output=True,
            text=True,
            timeout=timeout_s,
        )
    except subprocess.TimeoutExpired:
        print("gh pr view timed out", file=sys.stderr)
        return None
    if proc.returncode != 0:
        print((proc.stderr or proc.stdout or "gh pr view failed").strip(), file=sys.stderr)
        raise SystemExit(1)
    try:
        data = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError as error:
        print(f"invalid gh JSON: {error}", file=sys.stderr)
        raise SystemExit(1) from error
    head = str(data.get("headRefOid") or "")
    if not re.fullmatch(r"[0-9a-f]{40}", head):
        print(f"Unexpected PR head SHA: {head}", file=sys.stderr)
        raise SystemExit(1)
    comments = data.get("comments")
    return head, comments if isinstance(comments, list) else []


def trusted_comments(comments: list[dict], author: str) -> list[tuple[int, str]]:
    return [
        (index, str(comment.get("body") or ""))
        for index, comment in enumerate(comments)
        if isinstance(comment, dict)
        and isinstance(comment.get("author"), dict)
        and comment["author"].get("login") == author
    ]


def count_findings(body: str) -> int:
    return sum(1 for line in body.splitlines() if FINDING_LINE.match(line))


def template_ids(body: str) -> list[str]:
    section = TEMPLATE_SECTION.search(body)
    return sorted(set(TEMPLATE_ID.findall(section.group(0)))) if section else []


def expected_ids(body: str) -> list[str]:
    lines = [line for line in body.splitlines() if FINDING_LINE.match(line)]
    ids_in_template = template_ids(body)
    ids = set(ids_in_template)
    explicit = set()
    missing_positions = []
    for position, line in enumerate(lines, 1):
        match = FINDING_ID.search(line)
        if match:
            explicit.add(match.group(1))
            ids.add(match.group(1))
        else:
            missing_positions.append(position)
    if missing_positions:
        remaining = [fid for fid in ids_in_template if fid not in explicit]
        if len(remaining) >= len(missing_positions):
            ids.update(remaining)
        else:
            for position in missing_positions:
                candidate = f"F{position}"
                if candidate in ids:
                    number = 1
                    while f"F{number}" in ids:
                        number += 1
                    candidate = f"F{number}"
                ids.add(candidate)
    return sorted(ids)


def review_commit(body: str) -> tuple[str, bool]:
    section = TEMPLATE_SECTION.search(body)
    full = TEMPLATE_FULL_SHA.search(section.group(0)) if section else None
    short = REVIEW_COMMIT.search(body)
    header = short.group(1) if short else ""
    if full:
        if header and not full.group(1).startswith(header):
            return "", False
        return full.group(1), True
    if header:
        return header, False
    return "", False


def matches_head(ident: str, is_full: bool, head: str) -> bool:
    return bool(ident) and (ident == head if is_full else head.startswith(ident))


def is_review_comment(body: str) -> bool:
    lines = body.lstrip().splitlines()
    return bool(lines) and lines[0].strip() == REVIEW_MARKER


def review_for_head(comments: list[dict], reviewer: str, head: str) -> str:
    matches = []
    for _, body in trusted_comments(comments, reviewer):
        if not is_review_comment(body):
            continue
        ident, is_full = review_commit(body)
        if matches_head(ident, is_full, head):
            matches.append(body)
    return matches[-1] if matches else ""


def review_units(comments: list[dict], reviewer: str) -> list[dict]:
    units: list[dict] = []
    for index, body in trusted_comments(comments, reviewer):
        if not is_review_comment(body):
            continue
        has_template = bool(template_ids(body))
        if count_findings(body) == 0 and not has_template:
            if CLEAN_REVIEW.search(body):
                continue
            ident, is_full = review_commit(body)
            units.append(
                {
                    "index": index,
                    "body": body,
                    "ident": ident,
                    "is_full": is_full,
                    "unparseable": True,
                }
            )
            continue
        ident, is_full = review_commit(body)
        units.append(
            {
                "index": index,
                "body": body,
                "ident": ident,
                "is_full": is_full,
                "unparseable": False,
            }
        )
    return units


def labels_replies(comments: list[dict], author: str) -> list[tuple[int, str, str]]:
    replies: list[tuple[int, str, str]] = []
    for index, body in trusted_comments(comments, author):
        stripped = body.lstrip()
        match = LABELS_MARKER.match(stripped)
        if match:
            replies.append((index, match.group(1), stripped))
    return replies


def valid_disposition_ids(replies: list[tuple[int, str, str]]) -> set[str]:
    valid: set[str] = set()
    for _, _, body in replies:
        for line in body.splitlines():
            match = DISPOSITION_LINE.match(line)
            if not match:
                continue
            finding_id, disposition, rest = match.groups()
            compact = re.sub(r"[\s\-—–]+", "", rest)
            if PLACEHOLDER_FIELD.match(compact):
                continue
            if disposition == "fixed":
                if FIXED_SHA.match(rest):
                    valid.add(finding_id)
            elif compact:
                valid.add(finding_id)
    return valid


def review_satisfied(valid: set[str], review: str) -> bool:
    ids = expected_ids(review)
    findings = count_findings(review)
    if len(ids) < findings:
        return False
    if ids and not all(finding_id in valid for finding_id in ids):
        return False
    return len(valid) >= findings


def candidate_replies(unit: dict, comments: list[dict], responder: str) -> list[int]:
    ident, is_full = unit["ident"], unit["is_full"]
    if not ident or unit.get("unparseable"):
        return []
    options = []
    for index, sha, body in labels_replies(comments, responder):
        if index <= unit["index"]:
            continue
        if not (sha == ident if is_full else sha.startswith(ident)):
            continue
        if review_satisfied(valid_disposition_ids([(index, sha, body)]), unit["body"]):
            options.append(index)
    return options


def all_reviews_handled(
    units: list[dict], comments: list[dict], responder: str
) -> bool:
    candidates = [candidate_replies(unit, comments, responder) for unit in units]
    matched: dict[int, int] = {}

    def assign(unit_index: int, seen: set[int]) -> bool:
        for reply_index in candidates[unit_index]:
            if reply_index in seen:
                continue
            seen.add(reply_index)
            if reply_index not in matched or assign(matched[reply_index], seen):
                matched[reply_index] = unit_index
                return True
        return False

    for unit_index in range(len(units)):
        if not assign(unit_index, set()):
            return False
    return True


def main(argv: list[str]) -> int:
    args = parse_args(argv)
    if args.verify:
        snapshot = fetch_snapshot(args.pr, args.repo)
        if snapshot is None:
            return 1
        head, comments = snapshot
        if not review_for_head(comments, args.reviewer, head):
            print("REVIEW_NOT_READY")
            return 75
        units = review_units(comments, args.reviewer)
        if units and not all_reviews_handled(units, comments, args.responder):
            print("REVIEW_UNHANDLED")
            print("\n".join(unit["body"] for unit in units))
            return 1
        print("REVIEW_HANDLED")
        return 0

    deadline = time.monotonic() + args.timeout
    attempted = False
    while True:
        remaining = deadline - time.monotonic()
        if attempted and remaining <= 0:
            break
        call_timeout = 25.0 if remaining <= 0 else max(1.0, min(25.0, remaining))
        snapshot = fetch_snapshot(args.pr, args.repo, call_timeout)
        attempted = True
        if snapshot is not None:
            head, comments = snapshot
            body = review_for_head(comments, args.reviewer, head)
            if body:
                print(body)
                return 0
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(float(args.interval), remaining))
    print("REVIEW_NOT_READY")
    return 75


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
