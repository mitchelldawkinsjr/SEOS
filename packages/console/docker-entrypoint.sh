#!/bin/sh
set -eu
API_URL="${VITE_API_URL:-http://127.0.0.1:8788}"
CEZAR_URL="${VITE_CEZAR_BASE_URL:-http://127.0.0.1:4321}"
# config.js is public: never put the control-plane token here (the console asks for it).
# Escape for JS string literals
escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}
cat > /usr/share/nginx/html/config.js <<EOF
window.__SEOS__ = {
  apiUrl: "$(escape "$API_URL")",
  cezarBaseUrl: "$(escape "$CEZAR_URL")"
};
EOF
