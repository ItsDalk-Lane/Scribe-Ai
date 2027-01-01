set -eu
name="WikiCheck-$$"
hdiutil create -size 48m -fs HFS+ -volname "$name" "$WORK/$name.dmg"
hdiutil attach -nobrowse "$WORK/$name.dmg"
trap 'hdiutil detach "/Volumes/$name"' EXIT
WIKI_VOLUME="/Volumes/$name" node scripts/wiki-repair/migrate.mjs "$WORK/s0" "$OLD"
