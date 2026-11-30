#!/bin/sh
# Container entry point. A database uploaded as /data/import.db (see README
# 「搬移現有資料」) replaces the current one before the server starts.
set -e
if [ -f /data/import.db ]; then
  if [ -f /data/fantasy.db ]; then
    mkdir -p /data/backups
    mv /data/fantasy.db "/data/backups/replaced-$(date +%Y%m%d-%H%M%S).db"
  fi
  rm -f /data/fantasy.db-wal /data/fantasy.db-shm
  mv /data/import.db /data/fantasy.db
  echo "imported /data/import.db as the fantasy database"
fi
cd /app/src/api
exec uvicorn main:app --host 0.0.0.0 --port "${PORT:-8080}" --proxy-headers --forwarded-allow-ips='*'
