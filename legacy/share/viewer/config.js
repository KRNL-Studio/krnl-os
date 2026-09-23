/* Where the viewer talks to. The lead replaces `endpoint` at deploy time with
   the deployed edge-function URL, e.g.

     https://vbdsqeteqvsvvtgyqdkq.supabase.co/functions/v1/atlas-share

   The default points at share/dev-server.mjs on its default port, so cloning the
   repo and running `node share/dev-server.mjs` gives a working viewer with no
   configuration at all. */
window.ATLAS_SHARE = {
  endpoint: 'http://localhost:8787',
};
