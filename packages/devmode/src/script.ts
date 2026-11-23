/* devmode-loader.js: the loader as a script for apps with no bundler. Copy dist/devmode-loader.js into your
   public folder and include it:

     <script src="/devmode-loader.js" data-site="SITE_ID"></script>

   It takes data-site, and optionally data-build, data-mount and data-origin and data-member-origin, as startDevmode() takes them. */
import { startDevmode } from './loader.js';

const script = document.currentScript;
if (script instanceof HTMLScriptElement) {
  const { site = '', build, mount, origin, memberOrigin } = script.dataset;
  startDevmode({ site, build, mount, origin, memberOrigin });
}
