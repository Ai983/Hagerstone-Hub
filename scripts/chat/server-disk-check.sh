#!/bin/bash
# Runs ON THE SERVER (hsadmin's crontab, every 30 minutes):
#   */30 * * * * /home/hsadmin/chat-disk-check.sh >/dev/null 2>&1
# Measures the disk that holds the chat files and the database and reports it to chat
# (chat._disk_report, see supabase/sql/chat_10_disk.sql): the Health screen shows it, and
# the superadmins get a chat alert once it is more than 70% full. Prints nothing secret.
set -euo pipefail
PW="$(grep ^POSTGRES_PASSWORD= /opt/supabase/.env | cut -d= -f2)"
read -r total used avail <<<"$(df -PB1 /opt/supabase/volumes | awk 'NR==2 {print $2, $3, $4}')"
pct=$(awk -v u="$used" -v a="$avail" 'BEGIN { printf "%.1f", u * 100 / (u + a) }')
free=$(awk -v a="$avail" 'BEGIN { printf "%.1f", a / 1073741824 }')
tot=$(awk -v t="$total" 'BEGIN { printf "%.1f", t / 1073741824 }')
psql "postgresql://postgres:${PW}@127.0.0.1:54322/postgres" -v ON_ERROR_STOP=1 -qAtc \
  "SELECT chat._disk_report(${pct}, ${free}, ${tot})"
