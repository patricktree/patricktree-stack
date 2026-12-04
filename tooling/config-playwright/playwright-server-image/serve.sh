#!/bin/sh
# Runs Playwright Server and stops it once no client has been connected for 10 minutes. Test runs
# share this container and never stop it themselves, so idleness is the only signal that it is no
# longer needed. Stopping the server exits the container, and `--rm` removes it.
set -eu

# The container has its own network namespace, so this fixed port cannot collide with anything.
# Docker publishes it on a host port of its choosing (see `CONTAINER_PORT` in the global setup).
port=3000
idle_timeout_seconds=600
# Test runs touch this file via `docker exec` (see `ACTIVITY_MARKER_PATH` in the global setup) when
# they pick this container, so it is not stopped between that moment and the run's first browser
# connection.
activity_marker=/tmp/last-used
poll_interval_seconds=10

touch "${activity_marker}"

./node_modules/.bin/playwright run-server --host 0.0.0.0 --port "${port}" &
server_pid="${!}"

port_hex="$(printf '%04X' "${port}")"

while kill -0 "${server_pid}" 2>/dev/null; do
  sleep "${poll_interval_seconds}"

  # The kernel's TCP tables list the connections of the container's network namespace, which
  # Docker's port forwarding ends in. A server-side socket of an established connection (state 01)
  # has the server's port in its local address.
  if grep -qE "^ *[0-9]+: [0-9A-F]+:${port_hex} [0-9A-F]+:[0-9A-F]+ 01 " /proc/net/tcp /proc/net/tcp6 2>/dev/null; then
    touch "${activity_marker}"
  fi

  if [ "$(($(date +%s) - $(stat -c %Y "${activity_marker}")))" -ge "${idle_timeout_seconds}" ]; then
    echo "No client connected for ${idle_timeout_seconds} seconds, stopping Playwright Server"
    kill "${server_pid}"
    break
  fi
done

status=0
wait "${server_pid}" || status="${?}"
exit "${status}"
