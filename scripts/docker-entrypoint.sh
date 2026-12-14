#!/bin/sh
set -e

if [ "${DATABASE_URL#postgres}" = "$DATABASE_URL" ] && [ -z "$AMPLIFY_BACKEND_BRANCH_ARN" ] && [ -z "$AMPLIFY_DATABASE_HOST" ] && [ -z "$AMPLIFY_BACKEND_URL" ]; then
  node --disable-warning=ExperimentalWarning scripts/backup-db.mjs
  node ./node_modules/tsx/dist/cli.mjs scripts/migrate.ts
fi

exec node server.js
