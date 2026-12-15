---
name: code-review
description: Review code changes for correctness bugs, security issues and maintainability. Use when the user asks for a review of a diff, branch, PR or files.
---

# Code review

1. Establish the scope: `git diff` (unstaged), `git diff --staged`, or the branch diff against its base (`git merge-base HEAD main`). If the user named files, review those.
2. Read every changed file in full around the changes - not just the hunks - so you understand the surrounding code.
3. Look for, in priority order:
   - Correctness bugs: wrong logic, off-by-one errors, unhandled null/undefined, race conditions, broken error handling, wrong API usage.
   - Security: injection, missing validation of external input, secrets in code, unsafe deserialization, path traversal.
   - Behaviour changes the author may not intend.
   - Missing or weak tests for the new behaviour.
   - Maintainability: duplication, confusing names, dead code.
4. Verify each finding before reporting it: trace the code path, and run a test or script when you can. Drop anything you cannot substantiate.
5. Report findings ranked by severity. For each: file:line, what is wrong, a concrete failure scenario, and a suggested fix. If nothing survives verification, say the change looks good and why.
