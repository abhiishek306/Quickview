#!/bin/sh
set -eu

expected="${API_REPLICA_COUNT:-1}"
attempt=0
addresses=''

while [ "$attempt" -lt 60 ]; do
  addresses="$(nslookup api 127.0.0.11 2>/dev/null \
    | awk '/^Address/ { print $NF }' \
    | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' \
    | grep -v '^127\.' \
    | sort -u || true)"
  address_count="$(printf '%s\n' "$addresses" | awk 'NF { count += 1 } END { print count + 0 }')"
  if [ "$address_count" -ge "$expected" ]; then
    break
  fi
  attempt=$((attempt + 1))
  sleep 0.5
done

if [ "$address_count" -lt "$expected" ]; then
  printf 'Expected %s API addresses, found %s.\n' "$expected" "$address_count" >&2
  exit 1
fi

{
  cat <<'EOF'
log_format upstream '$http_x_load_test_run_id $upstream_addr $status $upstream_status';

upstream quickview_api {
EOF
  for address in $addresses; do
    printf '  server %s:3000;\n' "$address"
  done
  cat <<'EOF'
}

server {
  listen 8080;
  access_log /dev/stdout upstream;

  location / {
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Connection "";
    proxy_pass http://quickview_api;
    add_header X-Backend $upstream_addr always;
  }
}
EOF
} > /etc/nginx/conf.d/default.conf

exec nginx -g 'daemon off;'
