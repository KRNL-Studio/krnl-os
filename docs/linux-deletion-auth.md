# Linux deletion authentication

KRNL OS uses polkit to ask for administrator authentication before scheduling deletion of a
workspace or local profile. Start the app in an active graphical login with your desktop's polkit
authentication agent running. In Settings, type and submit the requested confirmation, then choose
**Use system authentication**. A successful prompt gives the open profile a ten-minute proof. The
existing deletion waiting periods still apply, and file removal uses the app's existing permissions.

## Debian package

Install KRNL OS from the official `.deb`. It depends on `polkitd` and installs the policy as a
root-owned, mode-0644 file at
`/usr/share/polkit-1/actions/studio.krnl.os.delete-local-data.policy`.
The package manager handles the file on upgrade and removal.

## AppImage

If Settings says the policy is missing, choose **Install policy**. Approve the system prompt
as an administrator. You only need to do this once per computer. KRNL OS checks the file and
waits for polkit to recognise the action. When Settings says **Policy installed**, choose
**Use system authentication** again. Installation alone cannot schedule a deletion.

The button uses `pkexec` and your desktop's polkit agent. The system may name `/bin/sh` in
the prompt. KRNL OS sends its built-in policy through a pipe and installs it at the same path
as the Debian package. It will not replace an existing file.

### Manual installation

If the button is unavailable or `pkexec` is missing, an administrator can install the policy
manually. Use the AppImage from the official
[KRNL OS release](https://github.com/KRNL-Studio/krnl-os-releases/releases). Verify the release
asset before you run its extraction command. For example, compare `sha256sum` of the downloaded
AppImage with the SHA-256 digest for that asset in the official release metadata. The administrator
should do this under their own account, then run the extraction in an empty directory.

```sh
image='/absolute/path/to/KRNL OS_<version>_amd64.AppImage'
policy='studio.krnl.os.delete-local-data.policy'
chmod u+x -- "$image"
"$image" --appimage-extract "usr/share/krnl-os/polkit/$policy"
```

Have the administrator install the extracted file from that directory using their normal privileged
administration session. The distro's polkit service and the desktop session's authentication agent
must also be available.

```sh
install -o root -g root -m 0644 \
  "squashfs-root/usr/share/krnl-os/polkit/studio.krnl.os.delete-local-data.policy" \
  "/usr/share/polkit-1/actions/studio.krnl.os.delete-local-data.policy"
```

Try system authentication again in Settings. When retiring the AppImage, an administrator can
remove the policy if the `.deb` package does not own it. AppImage updates leave the system policy in
place. Follow the matching release instructions if a future release changes the policy.

## When Settings cannot authenticate

- **Missing policy.** Choose **Install policy** or follow the manual steps above.
- **Read-only /usr.** Neither the button nor the manual command can install the policy there.
  Ask your administrator to include it in the system image using your distribution's tools.
- **Could not verify the policy.** Ask an administrator to compare the installed file with the
  release and check that `pkaction --action-id studio.krnl.os.delete-local-data` lists the action.
- **System authentication is unavailable in this Linux session.** Open the app in an active local
  graphical session with a polkit agent. If it remains unavailable, check that the system bus and
  `polkitd` are running.
- If you cancel or deny the prompt, or let it expire, you can try again in the deletion dialog.

## Release checks

On Linux, pass the bundles to the package checker. It checks the archive file type, owner,
permissions and dependency and compares both policy payloads with the source bytes.

```sh
bash krnl/tools/verify-linux-deletion-packages.sh '/path/to/KRNL OS_<version>_amd64.deb' \
  '/path/to/KRNL OS_<version>_amd64.AppImage'
```

Use a disposable Linux VM with a real session agent to test approving, denying and cancelling
both deletion prompts, including expiry while the prompt is open. With a fresh AppImage, cancel
**Install policy**, then retry and approve it. Check that Settings still requires a separate
deletion prompt. Test the `.deb` across install, upgrade and removal. Start a fresh
app instance for missing-policy and package-removal checks so an earlier proof cannot affect the
result. Confirm refusals leave
scheduling untouched and a successful prompt schedules only the confirmed deletion. A container
can verify the package layout and the unavailable system-bus path without installing the policy.
