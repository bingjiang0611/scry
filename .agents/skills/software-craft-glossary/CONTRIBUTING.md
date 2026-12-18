# Contributing

Thanks for helping improve the glossary.

## What makes a good contribution

- Add or improve a concept that helps builders make better decisions.
- Prefer plain language over impressive wording.
- Keep the shared entry shape: **Meaning**, **Use**, **Ask**, **Moves**, **Verify**, **Adjacent**.
- Include practical verification or diagnostic guidance.
- Add counterexamples and distinctions where confusion is common.
- Write original explanations. Do not paste copyrighted definitions or long source excerpts.

## Where terms go

Put the term in the narrowest relevant file under `terms/`. UX is deliberately broad; choose the UX subsection that matches the user's experience before choosing a systems section.

If a term spans sections, keep one canonical entry and mention it under **Adjacent** elsewhere.

## Before opening a pull request

Run:

```bash
python3 scripts/validate.py
# or on Windows: py -3 scripts/validate.py
```

Then check the rendered Markdown for readability. If you add or remove terms, update the count in `README.md` if it changes.

## Style

- Sentence case for headings.
- Precise, compact prose.
- No filler, hype, or encyclopedic digressions.
- No hidden implementation advice that contradicts accessibility, security, or correctness.
