#!/usr/bin/env bash
# free-memory.sh: how many MB a new job can really take here. All jobs of one account share a ceiling (cgroup memory.max)
# that the machine's own "available" does not show: above it the kernel stops a job while the machine still has room.
room=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
uid=$(id -u); base=/sys/fs/cgroup/user.slice/user-$uid.slice
for dir in "$base" "$base/user@$uid.service" "$base/user@$uid.service/app.slice"; do
  for limit in memory.max memory.high; do
    max=$(cat "$dir/$limit" 2>/dev/null) || continue
    [ "$max" = max ] && continue
    left=$(awk -v max="$max" -v now="$(cat "$dir/memory.current")" '$1 == "inactive_file" {print int((max - now + $2) / 1048576)}' "$dir/memory.stat")
    [ "$left" -lt "$room" ] && room=$left
  done
done
echo "$room"
