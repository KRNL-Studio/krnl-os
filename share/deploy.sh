#!/bin/sh
# Atlas sharing — copy the three build artefacts, then print what to do by hand.
set -e
cd "$(dirname "$0")"

cp ../app/web/style.css       viewer/atlas.css        # the viewer shows real board HTML
cp ../app/web/work-core.js    viewer/work-core.js     # owner mode replays the log in the browser
cp ../app/web/work-core.js    function/work-core.js   # so does the edge function, for project links

cat <<'EOF'
Copied: viewer/atlas.css, viewer/work-core.js, function/work-core.js

1. SQL         psql "$SUPABASE_DB_URL" -f sql/001_atlas_share.sql
               then insert the owner row at the bottom of that file.
2. Function    supabase functions deploy atlas-share --no-verify-jwt \
                 --project-ref vbdsqeteqvsvvtgyqdkq
               uploads function/index.ts + function/logic.js + function/work-core.js
               secrets: SUPABASE_DB_URL, ATLAS_VIEWER_BASE
                        (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided)
3. Viewer      set viewer/config.js endpoint to the deployed function URL,
               then push viewer/ to the rohit3a/atlas-share Pages repo.
4. Verify      node test.mjs <endpoint> <ownerKey>
EOF
