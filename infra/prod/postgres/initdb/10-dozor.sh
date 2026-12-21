#!/bin/sh
# First start of an empty data volume (official image entrypoint; it sources or runs this file). A child shell, so the entrypoint's
# own options are not touched; a failure aborts the start.
sh /etc/dozor/postgres/provision.sh || exit 1
