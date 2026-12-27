#!/bin/zsh
cd "${0:A:h}" || exit 1
url=http://localhost:8765/
if curl -fsS "${url}demo.json" 2>/dev/null | grep -q 'sing-app/1'; then
  open "$url"
  exit
fi
python3 tools/serve.py &
server=$!
trap 'kill "$server" 2>/dev/null' EXIT
for attempt in {1..50}; do
  kill -0 "$server" 2>/dev/null || exit 1
  if curl -fsS "${url}demo.json" 2>/dev/null | grep -q 'sing-app/1'; then
    open "$url"
    wait "$server"
    exit
  fi
  sleep 0.1
done
print 'Songline failed to start on port 8765.'
