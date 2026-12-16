The phone suite uses the design preview and local sample data. It never needs a backend or sign-in.

Run `npm run test:mobile`. The preview uses port 3058. The suite checks all main routes and overlays at 390 × 844 and 375 × 667, in WebKit and Chromium, in light and dark themes. It measures overflow, touch targets and input text sizes, runs axe without serious/critical exclusions, and exercises composer focus/resizing, scroll following, touch dismissal, table tools and board gestures.

The list regression checks cover issues, My issues, Inbox, agents and runs, docs, boards, history, members and devices. They check compact row heights, title-first issue metadata and nine complete issue rows at 390 × 844. Search includes populated results. Focus checks distinguish touch from keyboard opening for the thread, navigation drawer, issue properties, history sheet and import upload control, alongside the existing dialog trapping and restoration checks.

Headless engines do not open the native iOS keyboard. The suite exercises the visual viewport resize path; a physical iPhone check remains useful for the OS keyboard, predictive text and notch insets.

The document keyboard case uses the touch block menu and native text insertion, then checks the caret, formatting toolbar and slash menu above a shortened visual viewport. A desktop hardware Return event cannot reproduce native iOS keyboard input in headless WebKit.

For screenshots, start `npm run preview:design -- --port 3058 --strictPort`, then run `node e2e/capture.mjs after`. `ENGINE=chromium`, `WIDTHS=390,375,430,360` and `SCREENS=chat,doc,board` can narrow the run. Captures and measurements go to `$ATLAS_MOBILE_DIR`, or `atlas-mobile` in the system's temporary folder when it is unset. `npm run test:mobile` puts its report and failure traces there too. The screen inventory and interactions are in `screens.mjs`.

Phone boards deliberately allow viewing, touch pan/pinch and presenting. Canvas editing remains a desktop interaction. This keeps taps and swipes from accidentally moving or changing cards.
