---
name: test-driven
description: Implement a feature or fix a bug test-first. Use when the user asks for tests, TDD, or a bug fix that should be covered by a regression test.
---

# Test-driven workflow

1. Find the project's test setup: look for a test script in package.json / pyproject / Makefile, the test framework in use, and existing tests near the code you will touch. Match their style.
2. Write a failing test that captures the desired behaviour (or reproduces the bug). Run it and confirm it fails for the right reason.
3. Make the smallest change that makes the test pass. Run the test again.
4. Run the full relevant test suite to check for regressions.
5. Refactor if needed while keeping the tests green.
6. Report: the tests added, the change made, and the final test output summary.
