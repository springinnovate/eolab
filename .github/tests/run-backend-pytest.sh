#!/bin/sh
# Run one test group against the installed application from the repository root.
# sh .github/tests/run-backend-pytest.sh GROUP PYTHON [pytest options]
set -eu

case "$1" in
  backend-a-p) path_prefix='' ;;
  application) path_prefix=--ignore= ;;
  *) echo "Unknown backend test group: $1" >&2; exit 2 ;;
esac
python_executable=$2
shift 2

# Select the same paths positively on one runner and exclude them from normal
# discovery on the other. New or nested tests are covered by default.
for module in tests/test_[a-p]*.py; do
  set -- "$@" "$path_prefix$module"
done
# The workflow runs the reusable-process tests in a separate pytest invocation.
exec "$python_executable" -m pytest -o pythonpath=services/jobs -p no:cacheprovider \
  --ignore=tests/test_reusable_process.py "$@"
