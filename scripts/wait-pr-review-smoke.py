#!/usr/bin/env python3
"""Offline checks for scripts/wait-pr-review.sh, with fake gh snapshots."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest

SCRIPT = Path(__file__).with_name("wait-pr-review.sh")
FAKE_GH = """#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
if [[ -n ${GH_SLEEP:-} ]]; then sleep "$GH_SLEEP"; fi
count=0
if [[ -f "$COUNTER" ]]; then count=$(cat "$COUNTER"); fi
count=$((count + 1))
printf '%s' "$count" > "$COUNTER"
if [[ $count -le ${PENDING_CALLS:-0} ]]; then
  cat "$PENDING_JSON"
else
  cat "$READY_JSON"
fi
"""

HEAD_A = "0123456789abcdef0123456789abcdef01234567"
HEAD_B = "fedcba9876543210fedcba9876543210fedcba98"


def comment(body, author="bingjiang0611"):
    return {"author": {"login": author}, "body": body}


def snapshot(head, comments=()):
    return json.dumps({"headRefOid": head, "comments": list(comments)})


def review_body(commit, ids=("F1",), *, template=True, finding_ids=True):
    short = commit[:8]
    lines = [
        f"- **[IMPORTANT] issue {i}** (`a.ts:{i}`)"
        + (f" · `{fid}` · 3/3 票" if finding_ids else "")
        for i, fid in enumerate(ids, 1)
    ]
    body = (
        "<!-- review-kit:pr-review -->\n"
        "### review-kit 自动代码审查 — **需要关注**\n\n"
        f"commit `{short}` · mode `quick`\n\n"
        + "\n".join(lines)
        + "\n"
    )
    if template:
        template_lines = "\n".join(f"- {fid}: fixed — <fix commit sha>" for fid in ids)
        body += (
            "\n<details><summary>处理完后请回填结果（写给改代码的 Agent）</summary>\n\n"
            "```\n"
            f"<!-- review-kit:labels commit={commit} -->\n"
            f"{template_lines}\n"
            "```\n\n</details>\n"
        )
    return body


def labels_reply(commit, lines):
    return f"<!-- review-kit:labels commit={commit} -->\n" + "\n".join(lines)


class WaitPRReviewTests(unittest.TestCase):
    def run_script(
        self,
        args,
        ready,
        *,
        pending=None,
        pending_calls=0,
        gh_sleep="",
    ):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gh = root / "gh"
            gh.write_text(FAKE_GH)
            gh.chmod(0o700)
            ready_path = root / "ready.json"
            pending_path = root / "pending.json"
            ready_path.write_text(ready)
            pending_path.write_text(pending if pending is not None else ready)
            env = dict(
                os.environ,
                PATH=f"{root}:{os.environ['PATH']}",
                CALLS=str(root / "calls"),
                COUNTER=str(root / "counter"),
                READY_JSON=str(ready_path),
                PENDING_JSON=str(pending_path),
                PENDING_CALLS=str(pending_calls),
                GH_SLEEP=gh_sleep,
            )
            result = subprocess.run(
                ["bash", str(SCRIPT), *args],
                env=env,
                capture_output=True,
                text=True,
                timeout=5,
            )
            calls_path = root / "calls"
            calls = calls_path.read_text() if calls_path.exists() else ""
            return result, calls

    def test_wait_prints_review_for_current_head(self):
        body = review_body(HEAD_A)
        result, calls = self.run_script(["42", "--timeout", "0"], snapshot(HEAD_A, [comment(body)]))
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, body + "\n")
        self.assertEqual(calls.count("pr view"), 1)

    def test_wait_ignores_untrusted_author(self):
        body = review_body(HEAD_A)
        ready = snapshot(HEAD_A, [comment(body, author="mallory")])
        result, _ = self.run_script(["42", "--timeout", "0"], ready)
        self.assertEqual(result.returncode, 75)
        self.assertEqual(result.stdout, "REVIEW_NOT_READY\n")

    def test_wait_accepts_explicit_author(self):
        body = review_body(HEAD_A)
        ready = snapshot(HEAD_A, [comment(body, author="custom")])
        result, _ = self.run_script(["42", "--author", "custom", "--timeout", "0"], ready)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, body + "\n")

    def test_wait_polls_until_review_appears(self):
        body = review_body(HEAD_A)
        ready = snapshot(HEAD_A, [comment(body)])
        pending = snapshot(HEAD_A)
        result, calls = self.run_script(
            ["42", "--timeout", "30", "--interval", "0"],
            ready,
            pending=pending,
            pending_calls=1,
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, body + "\n")
        self.assertEqual(calls.count("pr view"), 2)

    def test_wait_timeout_caps_interval_and_gh_duration(self):
        started = time.monotonic()
        result, _ = self.run_script(
            ["42", "--timeout", "1", "--interval", "60"],
            snapshot(HEAD_A),
        )
        self.assertEqual(result.returncode, 75)
        self.assertLess(time.monotonic() - started, 3)
        started = time.monotonic()
        result, _ = self.run_script(
            ["42", "--timeout", "1", "--interval", "60"],
            snapshot(HEAD_A),
            gh_sleep="5",
        )
        self.assertEqual(result.returncode, 75)
        self.assertLess(time.monotonic() - started, 3)

    def test_wait_timeout_is_not_ready(self):
        result, calls = self.run_script(["42", "--timeout", "0"], snapshot(HEAD_A))
        self.assertEqual(result.returncode, 75)
        self.assertEqual(result.stdout, "REVIEW_NOT_READY\n")
        self.assertEqual(calls.count("pr view"), 1)

    def test_repo_argument_is_forwarded(self):
        result, calls = self.run_script(
            ["42", "owner/repo", "--timeout", "0"], snapshot(HEAD_A)
        )
        self.assertEqual(result.returncode, 75)
        self.assertIn("--repo owner/repo", calls)

    def test_invalid_arguments_never_call_gh(self):
        for args in (["latest"], ["42", "--timeout", "-1"], ["42", "noslash"]):
            with self.subTest(args=args):
                result, calls = self.run_script(args, snapshot(HEAD_A))
                self.assertEqual(result.returncode, 2)
                self.assertEqual(calls, "")

    def test_wait_and_verify_do_not_match_head_mentioned_in_finding_text(self):
        old_body = review_body(HEAD_A, ids=("F1",)).replace(
            "issue 1", f"issue about commit `{HEAD_B[:8]}`"
        )
        ready = snapshot(HEAD_B, [comment(old_body)])
        result, _ = self.run_script(["42", "--timeout", "0"], ready)
        self.assertEqual(result.returncode, 75)
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 75)
        self.assertEqual(result.stdout, "REVIEW_NOT_READY\n")

    def test_wait_ignores_quoted_labels_marker_for_other_commit(self):
        body = review_body(HEAD_A).replace(
            "- **[IMPORTANT] issue 1**",
            f"quoted <!-- review-kit:labels commit={HEAD_B} -->\n- **[IMPORTANT] issue 1**",
        )
        ready = snapshot(HEAD_B, [comment(body)])
        result, _ = self.run_script(["42", "--timeout", "0"], ready)
        self.assertEqual(result.returncode, 75)
        ready = snapshot(HEAD_A, [comment(body)])
        result, _ = self.run_script(["42", "--timeout", "0"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_distinct_reviews_need_separate_replies(self):
        first = comment(review_body(HEAD_A, ids=("F1",)))
        second = comment(
            review_body(HEAD_A, ids=("F1",)).replace("issue 1", "issue 1 follow-up")
        )
        reply = comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))
        ready = snapshot(HEAD_A, [first, second, reply])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))
        ready = snapshot(HEAD_A, [first, second, reply, reply])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)
        ready = snapshot(HEAD_A, [first, reply, second, reply])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_requires_reply_after_review_on_same_commit(self):
        first = comment(review_body(HEAD_A, ids=("F1",)))
        reply = comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))
        second = comment(review_body(HEAD_A, ids=("F1",)))
        ready = snapshot(HEAD_A, [first, reply])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)
        ready = snapshot(HEAD_A, [first, reply, second])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))
        ready = snapshot(
            HEAD_A,
            [first, reply, second, comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_missing_current_head_review_is_not_ready(self):
        old = comment(review_body(HEAD_A))
        ready = snapshot(HEAD_B, [old])
        result, calls = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 75)
        self.assertEqual(result.stdout, "REVIEW_NOT_READY\n")
        self.assertEqual(calls.count("pr view"), 1)

    def test_verify_partial_template_still_requires_missing_finding(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 2 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "- **[IMPORTANT] one** (`a.ts:1`) · `F1` · 3/3 票\n"
            "- **[NIT] two** (`b.ts:2`)\n\n"
            "<details><summary>处理完后请回填结果（写给改代码的 Agent）</summary>\n\n"
            "```\n"
            f"<!-- review-kit:labels commit={HEAD_A} -->\n"
            "- F1: fixed — <fix commit sha>\n"
            "```\n\n</details>\n"
        )
        for lines, expected in (
            (["- F1: fixed — abc1234", "- F99: harmless — fine"], 1),
            (["- F1: fixed — abc1234", "- F2: harmless — fine"], 0),
        ):
            with self.subTest(lines=lines):
                ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, lines))])
                result, _ = self.run_script(["42", "--verify"], ready)
                self.assertEqual(result.returncode, expected)

    def test_verify_numbered_finding_with_partial_template_is_required(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 2 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "- **[IMPORTANT] one** (`a.ts:1`) · `F1` · 3/3 票\n"
            "1. [NIT] Second finding in numbered format\n\n"
            "<details><summary>处理完后请回填结果（写给改代码的 Agent）</summary>\n\n"
            "```\n"
            f"<!-- review-kit:labels commit={HEAD_A} -->\n"
            "- F1: fixed — <fix commit sha>\n"
            "```\n\n</details>\n"
        )
        for lines, expected in (
            (["- F1: fixed — abc1234"], 1),
            (["- F1: fixed — abc1234", "- F2: harmless — fine"], 0),
        ):
            with self.subTest(lines=lines):
                ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, lines))])
                result, _ = self.run_script(["42", "--verify"], ready)
                self.assertEqual(result.returncode, expected)

    def test_verify_template_findings_without_finding_lines_need_reply(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 1 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "1. Important issue in a different list format\n\n"
            "<details><summary>处理完后请回填结果（写给改代码的 Agent）</summary>\n\n"
            "```\n"
            f"<!-- review-kit:labels commit={HEAD_A} -->\n"
            "- F1: fixed — <fix commit sha>\n"
            "```\n\n</details>\n"
        )
        ready = snapshot(HEAD_A, [comment(body)])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        ready = snapshot(
            HEAD_A,
            [comment(body), comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_numbered_markdown_link_is_not_a_finding(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 1 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "- **[IMPORTANT] one** (`a.ts:1`) · `F1` · 3/3 票\n"
            "1. [Open settings](https://example.com)\n\n"
            "<details><summary>处理完后请回填结果（写给改代码的 Agent）</summary>\n\n"
            "```\n"
            f"<!-- review-kit:labels commit={HEAD_A} -->\n"
            "- F1: fixed — <fix commit sha>\n"
            "```\n\n</details>\n"
        )
        ready = snapshot(
            HEAD_A,
            [comment(body), comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_inferred_ids_do_not_collide_with_explicit_ids(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 2 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "- **[IMPORTANT] one** (`a.ts:1`) · `F2` · 3/3 票\n"
            "- **[IMPORTANT] two** (`b.ts:2`)\n"
        )
        ready = snapshot(
            HEAD_A,
            [
                comment(body),
                comment(labels_reply(HEAD_A, ["- F2: fixed — abc1234", "- F99: harmless — fine"])),
            ],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        ready = snapshot(
            HEAD_A,
            [
                comment(body),
                comment(labels_reply(HEAD_A, ["- F2: fixed — abc1234", "- F1: harmless — fine"])),
            ],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_numbered_reproduction_steps_are_not_findings(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 1 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "- **[IMPORTANT] one** (`a.ts:1`) · `F1` · 3/3 票\n"
            "1. Open the app\n"
            "2. Retry the request\n\n"
            "<details><summary>处理完后请回填结果（写给改代码的 Agent）</summary>\n\n"
            "```\n"
            f"<!-- review-kit:labels commit={HEAD_A} -->\n"
            "- F1: fixed — <fix commit sha>\n"
            "```\n\n</details>\n"
        )
        ready = snapshot(
            HEAD_A,
            [comment(body), comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_merges_template_ids_with_recognized_findings(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 2 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "- **[IMPORTANT] one** (`a.ts:1`) · `F1` · 3/3 票\n"
            "1. Second finding in a different format\n\n"
            "<details><summary>处理完后请回填结果（写给改代码的 Agent）</summary>\n\n"
            "```\n"
            f"<!-- review-kit:labels commit={HEAD_A} -->\n"
            "- F1: fixed — <fix commit sha>\n"
            "- F2: fixed — <fix commit sha>\n"
            "```\n\n</details>\n"
        )
        ready = snapshot(
            HEAD_A,
            [comment(body), comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        ready = snapshot(
            HEAD_A,
            [
                comment(body),
                comment(
                    labels_reply(
                        HEAD_A,
                        ["- F1: fixed — abc1234", "- F2: fixed — abc1234"],
                    )
                ),
            ],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_identical_reviews_need_separate_replies(self):
        body = review_body(HEAD_A)
        reply = labels_reply(HEAD_A, ["- F1: fixed — abc1234"])
        ready = snapshot(
            HEAD_A,
            [
                comment(body, author="reviewbot"),
                comment(body, author="reviewbot"),
                comment(reply, author="maintainer"),
            ],
        )
        args = ["42", "--reviewer", "reviewbot", "--responder", "maintainer", "--verify"]
        result, _ = self.run_script(args, ready)
        self.assertEqual(result.returncode, 1)
        ready = snapshot(
            HEAD_A,
            [
                comment(body, author="reviewbot"),
                comment(body, author="reviewbot"),
                comment(reply, author="maintainer"),
                comment(reply, author="maintainer"),
            ],
        )
        result, _ = self.run_script(args, ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_ignores_quoted_review_marker_comment(self):
        quoted = "explaining the marker <!-- review-kit:pr-review --> in prose"
        clean = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **通过（未发现 Important 缺陷）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "本次改动未发现需要报告的代码缺陷。\n"
        )
        ready = snapshot(HEAD_A, [comment(quoted), comment(clean)])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "REVIEW_HANDLED\n")
        result, _ = self.run_script(["42", "--timeout", "0"], ready)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, clean + "\n")

    def test_verify_template_free_review_requires_full_reply_sha(self):
        body = review_body(HEAD_A, template=False)
        short_reply = labels_reply(HEAD_A[:8], ["- F1: fixed — abc1234"])
        ready = snapshot(HEAD_A, [comment(body), comment(short_reply)])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))
        full_reply = labels_reply(HEAD_A, ["- F1: fixed — abc1234"])
        ready = snapshot(HEAD_A, [comment(body), comment(full_reply)])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)

    def test_verify_passing_heading_alone_is_not_clean(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **通过（未发现 Important 缺陷）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "1. [NIT] A numbered finding in a passing review\n"
        )
        result, _ = self.run_script(
            ["42", "--verify"], snapshot(HEAD_A, [comment(body)])
        )
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))

    def test_verify_unparseable_review_is_not_clean(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            "### review-kit 自动代码审查 — **需要关注（发现 1 条 Important 问题）**\n\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n\n"
            "1. Important issue in an unknown format\n"
        )
        result, _ = self.run_script(
            ["42", "--verify"], snapshot(HEAD_A, [comment(body)])
        )
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))

    def test_verify_supports_distinct_reviewer_and_responder(self):
        body = review_body(HEAD_A)
        reply = labels_reply(HEAD_A, ["- F1: fixed — abc1234"])
        ready = snapshot(
            HEAD_A,
            [comment(body, author="reviewbot"), comment(reply, author="maintainer")],
        )
        result, _ = self.run_script(
            ["42", "--reviewer", "reviewbot", "--responder", "maintainer", "--verify"],
            ready,
        )
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "REVIEW_HANDLED\n")
        ready = snapshot(
            HEAD_A,
            [comment(body, author="reviewbot"), comment(reply, author="mallory")],
        )
        result, _ = self.run_script(
            ["42", "--reviewer", "reviewbot", "--responder", "maintainer", "--verify"],
            ready,
        )
        self.assertEqual(result.returncode, 1)
        ready = snapshot(HEAD_A, [comment(body, author="mallory")])
        result, _ = self.run_script(
            ["42", "--reviewer", "reviewbot", "--responder", "maintainer", "--verify"],
            ready,
        )
        self.assertEqual(result.returncode, 75)

    def test_verify_pass_without_findings_is_handled(self):
        pass_review = (
            "<!-- review-kit:pr-review -->\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n"
            "本次改动未发现需要报告的代码缺陷。\n"
        )
        result, _ = self.run_script(["42", "--verify"], snapshot(HEAD_A, [comment(pass_review)]))
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "REVIEW_HANDLED\n")

    def test_verify_findings_without_reply_is_unhandled(self):
        body = review_body(HEAD_A)
        result, _ = self.run_script(["42", "--verify"], snapshot(HEAD_A, [comment(body)]))
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))
        self.assertIn("- **[IMPORTANT] issue 1**", result.stdout)

    def test_verify_marker_only_or_partial_reply_is_unhandled(self):
        body = review_body(HEAD_A, ids=("F1", "F2"))
        for reply in (
            labels_reply(HEAD_A, []),
            labels_reply(HEAD_A, ["- F1: fixed — abc1234"]),
        ):
            with self.subTest(reply=reply):
                ready = snapshot(HEAD_A, [comment(body), comment(reply)])
                result, _ = self.run_script(["42", "--verify"], ready)
                self.assertEqual(result.returncode, 1)
                self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))

    def test_verify_fixed_requires_commit_id(self):
        body = review_body(HEAD_A, ids=("F1",))
        for reply_line in (
            "- F1: fixed",
            "- F1: fixed — <fix commit sha>",
            "- F1: fixed — abc123",
        ):
            with self.subTest(reply_line=reply_line):
                ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, [reply_line]))])
                result, _ = self.run_script(["42", "--verify"], ready)
                self.assertEqual(result.returncode, 1)
                self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))

    def test_verify_rejects_unfilled_placeholders(self):
        body = review_body(HEAD_A, ids=("F1", "F2"))
        replies = labels_reply(
            HEAD_A,
            ["- F1: fixed — abc1234", "- F2: wrong — <为什么不成立，指到具体代码>"],
        )
        ready = snapshot(HEAD_A, [comment(body), comment(replies)])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))

    def test_verify_rejects_malformed_dispositions(self):
        body = review_body(HEAD_A, ids=("F1",))
        bad_lines = (
            "- F1: wrongly",
            "- F1: fixed — scheduled for 20261218",
            "- F1: fixed — no commit available, see 12345678901234567890123456789012345678901",
            "- F1: fixed — abc1234x",
            "- F1: fixed — abc12",
        )
        for line in bad_lines:
            with self.subTest(line=line):
                ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, [line]))])
                result, _ = self.run_script(["42", "--verify"], ready)
                self.assertEqual(result.returncode, 1)
                self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))

    def test_verify_non_fixed_requires_reason(self):
        body = review_body(HEAD_A, ids=("F1",))
        for reply_line in ("- F1: wrong", "- F1: wrong —   "):
            with self.subTest(reply_line=reply_line):
                ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, [reply_line]))])
                result, _ = self.run_script(["42", "--verify"], ready)
                self.assertEqual(result.returncode, 1)
                self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))
        for reason in ("not reproducible", "the return type is Promise<void>"):
            ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, [f"- F1: wrong — {reason}"]))])
            result, _ = self.run_script(["42", "--verify"], ready)
            self.assertEqual(result.returncode, 0)
            self.assertEqual(result.stdout, "REVIEW_HANDLED\n")

    def test_verify_complete_reply_is_handled(self):
        body = review_body(HEAD_A, ids=("F1", "F2"))
        reply = labels_reply(
            HEAD_A,
            [f"- F1: fixed — {HEAD_B}", "- F2: wrong — not reproducible"],
        )
        ready = snapshot(HEAD_A, [comment(body), comment(reply)])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "REVIEW_HANDLED\n")

    def test_verify_ignores_untrusted_review_and_reply(self):
        body = review_body(HEAD_A)
        ready = snapshot(
            HEAD_A,
            [
                comment(body),
                comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]), author="mallory"),
            ],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))
        fake = review_body(HEAD_A)
        ready = snapshot(HEAD_A, [comment(fake, author="mallory")])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 75)
        self.assertEqual(result.stdout, "REVIEW_NOT_READY\n")

    def test_verify_requires_old_round_findings_to_be_replied(self):
        old_review = comment(review_body(HEAD_A, ids=("F1",)))
        new_pass = comment(
            "<!-- review-kit:pr-review -->\n"
            f"commit `{HEAD_B[:8]}` · mode `quick`\n"
            "本次改动未发现需要报告的代码缺陷。\n"
        )
        ready = snapshot(HEAD_B, [old_review, new_pass])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))
        ready = snapshot(
            HEAD_B,
            [old_review, new_pass, comment(labels_reply(HEAD_A, [f"- F1: fixed — {HEAD_B}"]))],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "REVIEW_HANDLED\n")

    def test_verify_partial_finding_ids_still_require_all_dispositions(self):
        body = (
            "<!-- review-kit:pr-review -->\n"
            f"commit `{HEAD_A[:8]}` · mode `quick`\n"
            "- **[IMPORTANT] one** (`a.ts:1`) · `F1` · 3/3 票\n"
            "- **[NIT] two** (`b.ts:2`)\n"
        )
        for lines, expected in (
            (["- F1: fixed — abc1234"], 1),
            (["- F1: fixed — abc1234", "- F99: harmless — fine"], 1),
            (["- F1: fixed — abc1234", "- F2: harmless — fine"], 0),
        ):
            with self.subTest(lines=lines):
                ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, lines))])
                result, _ = self.run_script(["42", "--verify"], ready)
                self.assertEqual(result.returncode, expected)

    def test_verify_large_body_without_reply_is_unhandled(self):
        body = review_body(HEAD_A, template=False, finding_ids=False)
        body = body.replace("issue 1", "issue 1 " + ("x" * 100_000))
        result, _ = self.run_script(["42", "--verify"], snapshot(HEAD_A, [comment(body)]))
        self.assertEqual(result.returncode, 1)
        self.assertTrue(result.stdout.startswith("REVIEW_UNHANDLED\n"))

    def test_verify_fallback_counts_valid_dispositions_without_template(self):
        body = review_body(HEAD_A, ids=("F1", "F2"), template=False, finding_ids=False)
        ready = snapshot(HEAD_A, [comment(body), comment(labels_reply(HEAD_A, ["- F1: fixed — abc1234"]))])
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 1)
        ready = snapshot(
            HEAD_A,
            [
                comment(body),
                comment(
                    labels_reply(
                        HEAD_A,
                        ["- F1: fixed — abc1234", "- F2: harmless — fine"],
                    )
                ),
            ],
        )
        result, _ = self.run_script(["42", "--verify"], ready)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "REVIEW_HANDLED\n")


if __name__ == "__main__":
    unittest.main()
