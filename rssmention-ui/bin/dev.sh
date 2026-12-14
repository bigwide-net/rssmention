#!/bin/bash
# Builds rssmention-ui (debug build, readable, with a source map) and serves it with the example forum.
#
#   bin/dev.sh              plain static server: URLs like /index.html?show=board&board=general
#   bin/dev.sh --rewrite    the server rewrites /p/* to index.html (as rssmention does): URLs like /p/board/general
#   bin/dev.sh --rewrite --port 8098 --theme themes/paper.css --data ../my-forum
#
# rssmention-ui remembers the URL style for 7 days (localStorage of the origin). To test the other
# mode, use another port, or clear the site data in the browser.
set -e
cd "$(dirname "$0")/.."
[ -d node_modules ] || npm install
# The shared libraries: bigwide-net/lib, next to the rssmention repository.
[ -d ../../lib ] || git clone https://github.com/bigwide-net/lib ../../lib
[ -d ../../lib/node_modules ] || (cd ../../lib && npm install)
[ -f example/.well-known/host-meta.json ] || node scripts/make-example.mjs
node scripts/build.mjs debug
exec node scripts/serve.mjs "$@"
