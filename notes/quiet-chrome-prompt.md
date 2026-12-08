# Quiet Chrome: agent prompt

Builds a Dock launcher that starts Chrome with `--silent-debugger-extension-api`,
which hides the "Claude started debugging this browser" bar. On a work Mac, IT
policy may block or ignore the launch switch; check `chrome://version`.

```
On this Mac, build a launcher app at ~/Applications/Quiet Chrome.app that starts
Google Chrome with --silent-debugger-extension-api, so the "Claude started
debugging this browser" bar stops appearing.

- Make it an AppleScript applet with osacompile. Behavior:
  - Chrome not running: `open -a 'Google Chrome' --args --silent-debugger-extension-api`.
  - Chrome running with the flag: just activate Chrome.
  - Chrome running without the flag: ask "Relaunch" or "Just switch". On Relaunch,
    quit Chrome, wait for it to exit, then launch with the flag.
  - Detect the flag from the main Chrome process's command line (`ps -axo command=`).
- Icon: take Chrome's full-resolution icon with NSWorkspace icon(forFile:) in a
  small Swift script. Draw a purple circle badge with a white "moon.fill" SF Symbol
  in the bottom-right corner, and build an .icns with iconutil. In the applet,
  replace applet.icns, delete Assets.car and the CFBundleIconName key from
  Info.plist, set LSUIElement to true, and re-sign with `codesign --force --deep -s -`.
- Back up ~/Library/Preferences/com.apple.dock.plist, add the app to the Dock with
  `defaults write com.apple.dock persistent-apps -array-add` plus `killall Dock`.
- Don't quit or relaunch my Chrome yourself. Tell me to click the new Dock icon,
  then check chrome://version for the flag.
```
