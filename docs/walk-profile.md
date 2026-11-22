# Walk a signed Mac release candidate

Use the **mac-walk-signed** artifact from the candidate's **KRNL release** workflow run. It contains **KRNL OS Walk.app**, packaged from the same Mac candidate and signed and notarised separately as `studio.krnl.os.walk`. This artifact is produced when the workflow has the Developer ID. Check the workflow run's commit before downloading.

Unpack the companion into a separate folder, for example `~/Downloads/KRNL Walk`. Leave the installed app running. Verify the companion and launch its executable from Terminal.

```sh
app="$HOME/Downloads/KRNL Walk/KRNL OS Walk.app"
codesign --verify --deep --strict "$app"
spctl --assess --type execute --verbose "$app"
exe=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$app/Contents/Info.plist")
"$app/Contents/MacOS/$exe" --profile walk-rc-1
```

Choose a fresh name for each candidate. Names start with `walk-`, followed by 1 to 32 lowercase ASCII letters, digits or hyphens. Use the explicit argument on every launch. The companion requires it, and the regular app's bundle refuses it.

## What to check

- The title reads **KRNL OS · Walk profile walk-rc-1**. **Settings → General → Account** reads **Walk profile walk-rc-1**.
- The new profile starts empty. Create a scratch workspace and write something in it. Quit, relaunch with the same argument, and confirm it is still there. WebKit storage is temporary, so local browser preferences and unsent drafts can reset.
- Check that both app windows keep working and that the walk instance's loopback port is recorded in `~/.krnl-os-walk/walk-rc-1/krnl.db.port`. A second launch of that name is refused while it is open. A different walk name starts its own core and uses its own port.
- The companion has no URL or file associations and no updater. Its startup and timing logs, when written, are in the profile directory. Keep the walkthrough on scratch data and test accounts.
- The desktop does not start or attach to the installed `krnld`. Leave the installed runner alone during a desktop walk. A separate runner walkthrough requires a disposable environment with its own home, kit, daemon `--dir` and explicit `--config`, paired to the walk instance.

## Walk device sync

Launch two companion processes with different walk names and the explicit sync switch.

```sh
"$app/Contents/MacOS/$exe" --profile walk-sync-a --walk-sync
"$app/Contents/MacOS/$exe" --profile walk-sync-b --walk-sync
```

Each profile starts with sync off. Opt in separately and reopen each with the same arguments. Use a scratch workspace in the first profile. Enrol it as the source, then use the pairing offer, request, challenge and comparison code to enrol the second profile as another device. The two profiles use distinct device roots and bind sync on loopback. They use no public relay or address lookup. When exercising the local sync API, exchange each profile's direct address with the other using its authenticated `peer` action. The device that accepts the pairing already receives the source address. Keep launch tokens and recovery words in the app. After catch-up, create one issue on the first profile and check it reaches the second.

## Walk the member tunnel

With an enrolled scratch workspace, put a private `public-ingress.json` in the walk profile directory. Set only `hostname` and `workspace`, using a dedicated test hostname and the scratch workspace's ID. Open that named walk profile with `--walk-sync --walk-tunnel`. It binds `ingress/public.sock` under that profile. The desktop supervises that attachment. The connector runs separately and must use its own test tunnel and configuration under the same walk directory. Stop that connector before removing the profile.

## Remove it

Quit the walk app first. From the same Terminal, run one command with the exact name.

```sh
"$app/Contents/MacOS/$exe" --remove-profile walk-rc-1
```

This removes that profile's data directory, its database key, sync device root and GitHub device credential if it has one. If the keychain refuses a deletion, rerun the command with the same name after restoring access. The command refuses names outside the walk pattern and refuses to remove an open profile.
