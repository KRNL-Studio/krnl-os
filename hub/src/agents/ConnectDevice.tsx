import { useEffect, useState } from 'react';
import { useMutation, useQuery } from 'convex/react';
import { Check, CircleAlert } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Copyable } from '@/components/Copyable';
import { AgentGlyph } from '@/components/texture/AgentGlyph';
import { SegmentedControl } from '@/components/ui/segmented';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PermsEditor } from '@/shell/PermsEditor';
import { PRESETS, type Perms } from '@/shell/access';
import { useWorkspace } from '@/shell/workspace';
import { errorText } from '@/lib/errors';
import {
  fetchKitKey,
  homeAddress,
  isLoopbackOrigin,
  krnldPairCommand,
  setupCommand,
  setupCommandState,
  systemOf,
  type DeviceSystem,
} from './setupCommand';
import { localRunnerBridge, thisComputer, type LocalRunnerBridge } from './localRunnerBridge';
import { useHomesContext } from '@/homes/context';
import { LOCAL_HOME_ID } from '@/homes/types';

/** What each system's krnld command does, and where krnld comes from there. */
const KRNLD_NOTE: Record<Exclude<DeviceSystem, 'windows'>, { title: string; note: string }> = {
  mac: {
    title: 'On a Mac with the KRNL OS app',
    note: 'It copies krnld, the KRNL OS runner, out of the app into ~/.local/bin unless one is there already, pairs it and starts it at login. If the app is not in Applications, change the path.',
  },
  linux: {
    title: 'On Linux',
    note: 'The KRNL OS .deb includes krnld on your PATH. The AppImage does not.',
  },
};

/** Connect a machine in one command. Its agents run on the Claude Code and
 *  Codex installed there, signed in with that person's own subscription. */
export function ConnectDevice({ onClose, bridge }: { onClose: () => void; bridge?: LocalRunnerBridge | null }) {
  const w = useWorkspace();
  const start = useMutation(api.keys.startPairing);
  const [label, setLabel] = useState('');
  const [perms, setPerms] = useState<Perms>(PRESETS[0].perms);
  const [pairing, setPairing] = useState<{ id: Id<'pairings'>; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [system, setSystem] = useState<DeviceSystem>(() => systemOf(navigator.userAgent));
  const os = system === 'windows' ? 'windows' : 'unix';
  // The open home's addresses: a remote home in the desktop window is its own, not the window's.
  const [{ site, api: apiUrl }] = useState(homeAddress);
  const status = useQuery(api.keys.pairing, pairing ? { pairingId: pairing.id } : 'skip');
  // KRNL OS on this computer vouches for the kit it ships with a key of its own; the command carries it.
  // Undefined while it is being asked for; the command waits for it on this computer.
  const [kitKey, setKitKey] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void fetchKitKey(site).then((k) => live && setKitKey(k));
    return () => {
      live = false;
    };
  }, [site]);
  // A KRNL OS at this computer's own address, in the desktop app with krnld inside it, runs krnld itself and moves its
  // pairing when its port moves (local_runner.rs); a pairing made by hand would keep the old port. Anywhere else (a
  // browser, a headless krnl-serve, a remote home at a loopback address) the command is the way.
  const homes = useHomesContext();
  const here = isLoopbackOrigin(apiUrl);
  const localHome = !homes || homes.home.id === LOCAL_HOME_ID;
  const [runner] = useState(() => (bridge === undefined ? localRunnerBridge() : bridge));
  const asks = here && localHome && !!runner;
  // Undefined while the app is asked; neither krnld block shows until it answers.
  const [appRunsKrnld, setAppRunsKrnld] = useState<boolean | undefined>(asks ? undefined : false);
  useEffect(() => {
    if (!asks || !runner) return;
    let live = true;
    void runner.status().then((s) => live && setAppRunsKrnld(!!s && s.state !== 'unavailable'));
    return () => {
      live = false;
    };
  }, [asks, runner]);
  const commandState = setupCommandState(site, kitKey);
  const command = pairing ? setupCommand({ origin: site, api: apiUrl, code: pairing.code, os, kitKey }) : '';
  const connected = status?.state === 'connected';
  // krnld, the runner, first; the device kit for machines krnld has no build for.
  const krnld = pairing ? krnldPairCommand({ api: apiUrl, code: pairing.code, system }) : null;

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent data-guard size="md">
        <DialogHeader>
          <DialogTitle>
            {connected ? `${status.device} is connected` : pairing ? 'Run this on the device' : 'Connect a device'}
          </DialogTitle>
          <DialogDescription>
            {pairing
              ? 'Paste it into a terminal there. It finds Claude Code and Codex, links this workspace and keeps the runner on.'
              : 'Its agents run through Claude Code and Codex on your own subscription. No API key needed.'}
          </DialogDescription>
        </DialogHeader>
        {!pairing ? (
          <div className="grid gap-4">
            <div className="grid gap-1.5">
              <Label htmlFor="device-name">Device name</Label>
              <Input
                id="device-name"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="MacBook, rog, office-linux"
              />
            </div>
            <PermsEditor idPrefix="key" value={perms} onChange={setPerms} />
          </div>
        ) : (
          <div className="grid gap-4">
            <SegmentedControl
              aria-label="Device's system"
              className="justify-self-start"
              value={system}
              onValueChange={setSystem}
              items={[
                { value: 'mac', label: 'macOS' },
                { value: 'linux', label: 'Linux' },
                { value: 'windows', label: 'Windows' },
              ]}
            />
            {krnld && system !== 'windows' && appRunsKrnld === true && (
              <div className="grid gap-1.5">
                <p className="text-sm text-muted-foreground" role="note">
                  krnld comes with the KRNL OS app. To run agents on {thisComputer()}, use Run agents on{' '}
                  {thisComputer()} on the Devices page in Settings: the app keeps it paired when its address changes.
                </p>
                <p className="pt-2 text-sm font-medium">Or use the device kit</p>
              </div>
            )}
            {krnld && system !== 'windows' && appRunsKrnld === false && (
              <div className="grid gap-1.5">
                <p className="text-sm font-medium">{KRNLD_NOTE[system].title}</p>
                {system === 'linux' && (
                  <p className="text-xs text-muted-foreground">
                    <a
                      href="https://github.com/KRNL-Studio/krnl-os/blob/main/docs/krnld.md#installing-krnld"
                      target="_blank"
                      rel="noreferrer"
                      className="text-foreground underline underline-offset-4"
                    >
                      Install krnld
                    </a>{' '}
                    first if it is missing, then run this command.
                  </p>
                )}
                <Copyable text={krnld} label="krnld command" />
                <p className="text-xs text-subtle-foreground">
                  {KRNLD_NOTE[system].note} To let edit runs work in your projects, add --projects and their folder
                  after the code.
                  {here &&
                    ` If the KRNL OS app on ${thisComputer()} holds this workspace, use Run agents on ${thisComputer()} on the Devices page in Settings instead: it keeps krnld paired when the app's port changes.`}
                </p>
                <p className="pt-2 text-sm font-medium">
                  {system === 'mac' ? 'No KRNL OS app on that Mac? Use the device kit' : 'Or use the device kit'}
                </p>
              </div>
            )}
            {!krnld && (
              <p className="text-xs text-subtle-foreground">krnld has no Windows build yet, so Windows uses the device kit.</p>
            )}
            {commandState === 'ready' ? (
              <Copyable text={command} label="setup command" />
            ) : commandState === 'loading' ? (
              <p className="flex items-center gap-2 text-base text-muted-foreground" role="status">
                <AgentGlyph state="running" /> Getting the setup command
              </p>
            ) : (
              <p className="text-base text-danger-fg" role="status">
                This copy of KRNL OS cannot vouch for its device kit, so a device cannot check what it installs. Update
                KRNL OS, then connect again.
              </p>
            )}
            {!status || status.state === 'waiting' ? (
              <p className="flex items-center gap-2 text-base text-muted-foreground" role="status">
                <AgentGlyph state="running" /> Waiting for the device. The code works once, for 15 minutes.
              </p>
            ) : status.state === 'expired' ? (
              <p className="text-base text-danger-fg" role="status">
                This code expired. Close this and connect again.
              </p>
            ) : (
              <ul className="space-y-1.5 text-base" role="status" aria-label="What the device found">
                {status.found.map((f) => (
                  <li key={f.name} className="flex items-center gap-2">
                    {f.ready ? (
                      <Check className="size-4 text-success-fg" aria-hidden />
                    ) : (
                      <CircleAlert className="size-4 text-warning-fg" aria-hidden />
                    )}
                    <span className="font-medium">
                      {f.name}@{status.device}
                    </span>
                    <span className="text-muted-foreground">
                      {f.note}
                      {!f.ready && f.note?.startsWith('run:') && ' on the device, then it is ready'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="text-xs text-subtle-foreground">
              Both need{' '}
              <a
                className="text-muted-foreground underline underline-offset-2"
                href="https://claude.com/product/claude-code"
                target="_blank"
                rel="noreferrer"
              >
                Claude Code
              </a>{' '}
              or{' '}
              <a
                className="text-muted-foreground underline underline-offset-2"
                href="https://developers.openai.com/codex/cli"
                target="_blank"
                rel="noreferrer"
              >
                Codex
              </a>
              , signed in. The device kit also needs Node 18+.
            </p>
          </div>
        )}
        <DialogFooter>
          {pairing ? (
            <Button onClick={onClose} variant={connected ? 'primary' : 'ghost'}>
              {connected ? 'Done' : 'Close'}
            </Button>
          ) : (
            <>
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button
                requiresServer
                variant="primary"
                disabled={!label.trim() || busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const r = await start({ workspaceId: w.workspace._id, label, perms });
                    setPairing({ id: r.pairingId, code: r.code });
                  } catch (e) {
                    toast.error(errorText(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Get setup command
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
