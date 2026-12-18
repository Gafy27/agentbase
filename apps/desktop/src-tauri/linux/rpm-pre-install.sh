#!/bin/sh
# Runs as root before the new files are unpacked. Closes the running desktop app of any user, so the new install does not
# hand off to an old copy (its single-instance lock) and the app that opens is this build. A running copy is matched by its
# program file, not its command line (which is just the name), and a copy whose file was replaced shows "(deleted)" after the path.
stop() {
  signal=$1
  for proc in /proc/[0-9]*; do
    exe=$(readlink "$proc/exe" 2>/dev/null || true)
    case "$exe" in
      /usr/bin/agentbase-desktop|"/usr/bin/agentbase-desktop (deleted)") kill "-$signal" "${proc#/proc/}" 2>/dev/null || true ;;
    esac
  done
}
stop TERM
sleep 2
stop KILL
exit 0
