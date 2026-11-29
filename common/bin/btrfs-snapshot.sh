#!/bin/sh
set -eu

target="/snapshots/@root-auto-$(date +%Y-%m-%d)"
if [ ! -e "$target" ]; then
    btrfs subvolume snapshot / "$target"
fi

set -- /snapshots/@root-auto-*
if [ "$1" = "/snapshots/@root-auto-*" ]; then
    exit 0
fi

while [ "$#" -gt 7 ]; do
    btrfs subvolume delete "$1"
    shift
done
