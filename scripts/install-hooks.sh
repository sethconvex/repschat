#!/bin/sh
# Runs the latency suite in the background after each commit (scripts/latency.sh).
cd "$(dirname "$0")/.." || exit 1
cat > .git/hooks/post-commit <<'HOOK'
#!/bin/sh
nohup sh scripts/latency.sh >/dev/null 2>&1 &
HOOK
chmod +x .git/hooks/post-commit
echo "post-commit hook installed"
