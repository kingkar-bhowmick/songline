#!/bin/zsh
cd "${0:A:h}" || exit 1
url=http://localhost:8765/
if curl -fsS "${url}demo.json" 2>/dev/null | grep -q 'sing-app/1'; then
  if [[ -x .venv-vocals/bin/python ]] && ! curl -fsS -H 'X-Songline: vocals' "${url}api/vocal" >/dev/null 2>&1; then
    print 'Songline is already running without vocal extraction. Stop that server and reopen this launcher to enable it.'
  fi
  open "$url"
  exit
fi
if [[ -x .venv-vocals/bin/python ]] && .venv-vocals/bin/python -c 'from importlib.util import find_spec; import sys; sys.exit(not all(find_spec(name) for name in ("mlx_audio_separator", "librosa", "onnx", "soundfile")))' 2>/dev/null; then
  .venv-vocals/bin/python tools/serve.py --vocals &
else
  python3 tools/serve.py &
fi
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
