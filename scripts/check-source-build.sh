#!/usr/bin/env bash
# Compare the default command from a clean archive with the full-history release.
set -euo pipefail

release=$PWD
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/source" "$work/home"
git archive HEAD | tar -xf - -C "$work/source"
(
    cd "$work/source"
    # Protect both package installation and the build. Keep the warm npm cache,
    # but an installer writing to either sync destination must fail even as root.
    cache=$(npm config get cache)
    touch "$work/home/Desktop"
    export HOME="$work/home" SCRIBE_VAULT_PLUGIN_DIR="$work/home/Desktop/plugin" npm_config_cache="$cache"
    npm ci --prefer-offline
    npm run build
    for file in main.js manifest.json styles.css; do
        cmp -- "$file" "$release/$file"
    done
)
