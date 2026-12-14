#!/usr/bin/env bash
# The app steps of action.yml, for an app that isn't hosted yet: it runs inside the GitHub runner
# for the length of the job. Commands come in as env vars and are run with bash -c, so nothing
# typed in VeriQ is pasted into this script. Kept as a file so test/action-sim.ts runs it as is.
#
#   prepare  copy .env.example to .env (if there is no .env), install, build, migrate, seed
#   start    start the app in the background, its output in $RUNNER_TEMP/veriq-app.log
#   wait     until APP_URL answers (any HTTP status), the app stops, or APP_TIMEOUT passes
#   stop     print the end of the app's log in a folded group, stop the app
#
# A failed step writes one line to $PROBLEM: the "Couldn't test" reason VeriQ shows.
set -uo pipefail

tmp="${RUNNER_TEMP:?RUNNER_TEMP is not set}"
log="$tmp/veriq-app.log" pidfile="$tmp/veriq-app.pid" exitfile="$tmp/veriq-app.exit"
problem() { printf '%s\n' "$1" > "${PROBLEM:-$tmp/veriq-app-problem.txt}"; echo "::error title=VeriQ: your app::$1"; }

step() { # step <what> <command>
  echo "::group::$1: $2"
  bash -eo pipefail -c "$2"
  local code=$?
  echo "::endgroup::"
  if [ $code -ne 0 ]; then
    problem "Your app couldn't be prepared in GitHub: the $1 command ($2) failed with exit code $code. Its output is in the job's \"Prepare your app\" step."
    exit 1
  fi
}

case "${1:-}" in
  prepare)
    if [ ! -f .env ] && [ -f .env.example ]; then
      cp .env.example .env
      echo "Copied .env.example to .env (variables set by the workflow win over it)"
    fi
    install="${APP_INSTALL:-}"
    if [ -z "$install" ]; then
      if [ -f pnpm-lock.yaml ]; then install="corepack enable && pnpm install --frozen-lockfile"
      elif [ -f yarn.lock ]; then install="corepack enable && yarn install"
      elif [ -f package-lock.json ]; then install="npm ci"
      elif [ -f package.json ]; then install="npm install"
      fi
    fi
    [ -n "$install" ] && step install "$install"
    [ -n "${APP_BUILD:-}" ] && step build "$APP_BUILD"
    [ -n "${APP_MIGRATE:-}" ] && step migration "$APP_MIGRATE"
    [ -n "${APP_SEED:-}" ] && step seed "$APP_SEED"
    exit 0
    ;;

  start)
    rm -f "$exitfile"
    echo "Starting your app: $APP_START"
    # Its own process group, so "stop" ends everything it started; its exit code is kept
    EXITFILE="$exitfile" setsid bash -c 'bash -c "$APP_START"; echo $? > "$EXITFILE"' > "$log" 2>&1 < /dev/null &
    echo $! > "$pidfile"
    exit 0
    ;;

  wait)
    url="${APP_URL:?app-url is required with app-start}"
    timeout="${APP_TIMEOUT:-180}"
    case "$timeout" in ''|*[!0-9]*) timeout=180 ;; esac
    deadline=$((SECONDS + timeout))
    while :; do
      code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$url" 2>/dev/null || true)
      if [ -n "$code" ] && [ "$code" != "000" ]; then
        echo "Your app answers at $url (HTTP $code)"
        exit 0
      fi
      # Exited with an error: no point waiting (exit 0 = it started something in the background)
      if [ -f "$exitfile" ] && [ "$(cat "$exitfile")" != "0" ]; then
        last=$(grep -v '^\s*$' "$log" 2>/dev/null | tail -n 1 | cut -c1-300)
        problem "Your app stopped right after starting in GitHub (exit code $(cat "$exitfile")).${last:+ Last line of its output: $last}"
        echo "::group::The end of your app's output"; tail -n 60 "$log" 2>/dev/null; echo "::endgroup::"
        exit 1
      fi
      if [ $SECONDS -ge $deadline ]; then
        problem "Your app didn't answer at $url within ${timeout}s in GitHub. Check that it listens on that port (the PORT variable) and on 127.0.0.1 or 0.0.0.0."
        echo "::group::The end of your app's output"; tail -n 60 "$log" 2>/dev/null; echo "::endgroup::"
        exit 1
      fi
      sleep 2
    done
    ;;

  stop)
    if [ -f "$log" ]; then
      echo "::group::Your app's output (last 200 lines)"; tail -n 200 "$log"; echo "::endgroup::"
    fi
    if [ -f "$pidfile" ]; then
      pid=$(cat "$pidfile")
      kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
      for _ in 1 2 3 4 5; do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
      kill -KILL -- "-$pid" 2>/dev/null || true
      rm -f "$pidfile"
      echo "Your app was stopped"
    fi
    exit 0
    ;;

  *)
    echo "usage: app.sh prepare|start|wait|stop" >&2
    exit 2
    ;;
esac
