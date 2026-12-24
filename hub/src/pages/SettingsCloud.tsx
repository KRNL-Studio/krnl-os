import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
import { cloudAccess, planLabel, statusLabel, type CloudAccount, type CloudPage } from '@/homes/cloud';
import { CloudSignIn } from '@/homes/CloudSignIn';
import { homesEnabled } from '@/homes/connection';
import { useHomesContext } from '@/homes/context';
import { HostBadge } from '@/homes/HomeBadge';
import { forgetHomeTyping } from '@/homes/signOut';
import { isMac } from '@/lib/keys';
import { SettingsList } from '@/pages/SettingsSection';

const THIS_COMPUTER = isMac ? 'this Mac' : 'this computer';

/*
 * Settings, KRNL Cloud: in the desktop app's window only.
 * - On a Cloud home: which workspace this is, its plan and state, and links to its billing on the KRNL Cloud
 *   dashboard and to this workspace's export.
 * - On this computer's home, for a device signed in to KRNL Cloud: that a move into KRNL Cloud is not open yet (a
 *   KRNL Cloud workspace's core does not take a moved workspace), the dashboard, and Sign out. Signed out, nothing
 *   is shown and KRNL Cloud is not asked anything: Sharing offers KRNL Cloud, and the add dialog asks it once
 *   the person chooses it.
 * An app without KRNL Cloud sign-in shows nothing here.
 */
export function SettingsCloud({ workspaceId }: { workspaceId: string }) {
  const ctx = useHomesContext();
  if (!ctx || !homesEnabled()) return null;
  return <CloudCard workspaceId={workspaceId} ctx={ctx} />;
}

type Loaded = { account: CloudAccount | null } | 'unavailable' | null;

function CloudCard({
  workspaceId,
  ctx,
}: {
  workspaceId: string;
  ctx: NonNullable<ReturnType<typeof useHomesContext>>;
}) {
  const { home, registry, env } = ctx;
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState<Loaded>(null);
  const [loads, setLoads] = useState(0);
  const cloud = cloudAccess(env.bridge);
  // A Cloud home lists the account's workspaces, for its plan: that asks KRNL Cloud. This computer's home shows only
  // the account this device keeps (its keychain), and a server's home shows nothing, so neither asks KRNL Cloud.
  const onCloud = home.authMode === 'cloud' && !!home.cloudWorkspace;
  const asks = onCloud || home.hostType === 'local';
  useEffect(() => {
    if (!asks) return;
    let live = true;
    cloudAccess(env.bridge)
      .account({ list: onCloud })
      .then((a) => live && setLoaded(a === 'unavailable' ? 'unavailable' : { account: a }))
      .catch(() => live && setLoaded({ account: null }));
    return () => {
      live = false;
    };
  }, [env.bridge, loads, asks, onCloud]);

  if (loaded === null || loaded === 'unavailable') return null;
  const account = loaded.account;
  const open = (page: CloudPage, workspace?: string) =>
    void cloud.open(page, workspace).catch((e: unknown) => toast.error(e instanceof Error ? e.message : String(e)));
  const signOut = async () => {
    try {
      await cloud.signOut();
      // The sign-in was every Cloud home's.
      await Promise.all(registry.list().filter((h) => h.authMode === 'cloud').map((h) => forgetHomeTyping(h.id)));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    setLoads((n) => n + 1);
  };

  if (onCloud) {
    const listed = account?.workspaces.find((w) => w.id === home.cloudWorkspace);
    return (
      <SettingsList title="KRNL Cloud">
        <p className="mb-3 text-xs text-subtle-foreground">This home is a workspace on KRNL Cloud. Its plan and billing are on the KRNL Cloud dashboard.</p>
        <Card data-testid="cloud-card">
          <Table>
            <TableBody>
              <TableRow className="hover:bg-transparent">
                <TableCell className="w-32 text-muted-foreground">Home</TableCell>
                <TableCell>
                  <span className="inline-flex items-center gap-2">
                    {home.name} <HostBadge hostType="cloud" label={home.name} />
                  </span>
                  <span className="block font-mono text-xs text-muted-foreground">{home.endpointUrl}</span>
                </TableCell>
              </TableRow>
              <TableRow className="hover:bg-transparent">
                <TableCell className="text-muted-foreground">Plan</TableCell>
                <TableCell data-testid="cloud-plan">
                  {listed
                    ? `${planLabel(listed.plan)} · ${statusLabel(listed.status)}`
                    : account
                      ? 'Not listed for this account'
                      : 'Sign in to see it'}
                </TableCell>
              </TableRow>
              <TableRow className="hover:bg-transparent">
                <TableCell className="text-muted-foreground">Account</TableCell>
                <TableCell>{account ? account.email : 'Not signed in on this device'}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
          <div className="flex flex-wrap gap-2 border-t border-border p-3">
            {account ? (
              <>
                {listed?.billing_portal && (
                  <Button variant="secondary" size="sm" onClick={() => open('billing', home.cloudWorkspace)}>
                    Manage billing
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => void navigate(`/w/${workspaceId}/settings/export`)}>
                  Export workspace
                </Button>
                <Button variant="secondary" size="sm" onClick={() => open('dashboard')}>
                  Open the dashboard
                </Button>
                <Button variant="ghost" size="sm" className="ml-auto" onClick={() => void signOut()}>
                  Sign out of KRNL Cloud
                </Button>
              </>
            ) : (
              <CloudSignIn registry={registry} env={env} onSignedIn={() => setLoads((n) => n + 1)} />
            )}
          </div>
        </Card>
      </SettingsList>
    );
  }

  if (home.hostType !== 'local' || !account) return null;
  return (
    <SettingsList title="Move to KRNL Cloud">
      <p className="mb-3 text-xs text-subtle-foreground">KRNL Cloud runs a workspace for you, with backups and billing in one place.</p>
      <Card variant="padded" className="grid gap-3" data-testid="cloud-move-card">
        <p className="text-base text-muted-foreground">
          Moving {THIS_COMPUTER}’s workspaces into KRNL Cloud is not open yet. You can create a workspace on KRNL Cloud
          and open it here beside this one, or move this home to your own server above.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base">KRNL Cloud account: {account.email}</span>
          <Button variant="secondary" size="sm" className="ml-auto" onClick={() => open('dashboard')}>
            Open the dashboard
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void signOut()}>
            Sign out of KRNL Cloud
          </Button>
        </div>
      </Card>
    </SettingsList>
  );
}
