#!/bin/sh
set -eu

if [ -n "${DOCKER_DATABASE_URL:-}" ]; then
  export DATABASE_URL="$DOCKER_DATABASE_URL"
elif [ "${DOCKER_REWRITE_LOCALHOST_DB:-}" = "true" ] && [ -n "${DATABASE_URL:-}" ]; then
  DATABASE_URL=$(node --input-type=commonjs <<'NODE'
const original = process.env.DATABASE_URL;
let url;
try {
  url = new URL(original);
} catch {
  console.error('DATABASE_URL must be a valid connection URL');
  process.exit(1);
}

if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname.toLowerCase())) {
  url.hostname = 'host.docker.internal';
  process.stdout.write(url.href);
} else {
  process.stdout.write(original);
}
NODE
  )
  export DATABASE_URL
fi

exec "$@"
