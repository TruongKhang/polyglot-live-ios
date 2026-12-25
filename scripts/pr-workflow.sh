#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-help}"
BRANCH_ARG="${2:-}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

run_verify() {
  echo "==> Step 1/3: Syntax & JSON checks (scripts/check.mjs)"
  node scripts/check.mjs

  echo "==> Step 2/3: Repo hygiene & secret scan (scripts/ci-hygiene.mjs)"
  node scripts/ci-hygiene.mjs

  echo "==> Step 3/3: Strict zero-regression eval vs origin/main baseline"
  TMP_BASE="$(mktemp)"
  trap 'rm -f "$TMP_BASE"' EXIT
  if git show origin/main:eval/baseline.json > "$TMP_BASE" 2>/dev/null && [ -s "$TMP_BASE" ]; then
    echo "Comparing against origin/main:eval/baseline.json"
  else
    echo "origin/main:eval/baseline.json not found locally; comparing against eval/baseline.json"
    cp eval/baseline.json "$TMP_BASE"
  fi
  node eval/run-eval.mjs --strict --baseline "$TMP_BASE" --verify-pr-baseline eval/baseline.json
  rm -f "$TMP_BASE"
  trap - EXIT
  echo "All local PR verification checks PASSED."
}

case "$ACTION" in
  start)
    if [ -z "$BRANCH_ARG" ]; then
      echo "Usage: ./scripts/pr-workflow.sh start <branch-name>" >&2
      exit 1
    fi
    if [ -n "$(git status --porcelain)" ]; then
      echo "Working tree is not clean. Commit or stash changes before starting a new branch." >&2
      exit 1
    fi
    git fetch origin
    git checkout main
    git pull --ff-only origin main
    git checkout -b "$BRANCH_ARG"
    echo "Created and switched to branch '$BRANCH_ARG' from up-to-date main."
    ;;
  verify)
    run_verify
    ;;
  push)
    CURRENT="$(git rev-parse --abbrev-ref HEAD)"
    if [ "$CURRENT" = "main" ] || [ "$CURRENT" = "master" ] || [ -z "$CURRENT" ]; then
      echo "Refusing to push directly from '$CURRENT'. Create a feature branch first." >&2
      exit 1
    fi
    if [ "$BRANCH_ARG" != "--skip-verify" ]; then
      run_verify
    fi
    git push -u origin "$CURRENT"
    echo ""
    echo "Branch '$CURRENT' pushed to origin."
    echo "Open Pull Request: https://github.com/TruongKhang/polyglot-live-ios/compare/main...${CURRENT}?expand=1"
    ;;
  *)
    echo "Polyglot Live PR Workflow Helper"
    echo "  start <branch-name>  Fetch origin/main, update main, and create a new feature branch"
    echo "  verify               Run check.mjs, ci-hygiene.mjs, and strict eval vs origin/main"
    echo "  push [--skip-verify] Push current feature branch and print the GitHub PR creation URL"
    ;;
esac
