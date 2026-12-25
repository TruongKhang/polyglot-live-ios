#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-help}"
shift || true
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

resolve_gh() {
  if [ -x "${HOME}/.gemini/config/plugins/github/skills/github/scripts/gh" ]; then
    echo "${HOME}/.gemini/config/plugins/github/skills/github/scripts/gh"
  elif [ -x "/opt/antigravity/bin/gh" ]; then
    echo "/opt/antigravity/bin/gh"
  elif command -v gh >/dev/null 2>&1; then
    command -v gh
  fi
}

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
    BRANCH_ARG="${1:-}"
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
    SKIP_VERIFY=0
    NO_PR=0
    for arg in "$@"; do
      case "$arg" in
        --skip-verify) SKIP_VERIFY=1 ;;
        --no-pr) NO_PR=1 ;;
      esac
    done
    CURRENT="$(git rev-parse --abbrev-ref HEAD)"
    if [ "$CURRENT" = "main" ] || [ "$CURRENT" = "master" ] || [ -z "$CURRENT" ]; then
      echo "Refusing to push directly from '$CURRENT'. Create a feature branch first." >&2
      exit 1
    fi
    if [ "$SKIP_VERIFY" = "0" ]; then
      run_verify
    fi
    git push -u origin "$CURRENT"
    echo ""
    echo "Branch '$CURRENT' pushed to origin."

    OPENED_PR_URL=""
    if [ "$NO_PR" = "0" ]; then
      GH_BIN="$(resolve_gh || true)"
      if [ -n "$GH_BIN" ]; then
        EXISTING_URL="$("$GH_BIN" pr view "$CURRENT" --json url --jq .url 2>/dev/null || true)"
        if [ -n "$EXISTING_URL" ]; then
          OPENED_PR_URL="$EXISTING_URL"
          echo "Pull Request already open: $OPENED_PR_URL"
        else
          CREATED_URL="$("$GH_BIN" pr create --base main --head "$CURRENT" --fill 2>/dev/null || true)"
          if [ -n "$CREATED_URL" ]; then
            OPENED_PR_URL="$CREATED_URL"
            echo "Opened Pull Request: $OPENED_PR_URL"
          fi
        fi
      fi
    fi

    if [ -z "$OPENED_PR_URL" ]; then
      echo "Open Pull Request: https://github.com/TruongKhang/polyglot-live-ios/compare/main...${CURRENT}?expand=1"
    fi
    ;;
  *)
    echo "Polyglot Live PR Workflow Helper"
    echo "  start <branch-name>             Fetch origin/main, update main, and create a new feature branch"
    echo "  verify                          Run check.mjs, ci-hygiene.mjs, and strict eval vs origin/main"
    echo "  push [--skip-verify] [--no-pr]  Push branch and auto-open PR via gh (or print URL)"
    ;;
esac
