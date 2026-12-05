import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { Cloud } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cloudAccess, planLabel, statusLabel, type CloudAccount, type CloudPage } from '@/homes/cloud';
import { CloudSignIn } from '@/homes/CloudSignIn';
import { homesEnabled } from '@/homes/connection';
import { useHomesContext } from '@/homes/context';
import { SettingsGroup, SettingsRow } from '@/pages/SettingsSection';

/*
 * Settings, KRNL Cloud: in the desktop app's window only.
 * - On a Cloud home: which workspace this is, its plan and state, and links to its billing on the KRNL Cloud
 *   dashboard and to this workspace's export.
 * - On this computer's home: how to have a workspace on KRNL Cloud. A move into KRNL Cloud is not open yet (a
 *   KRNL Cloud workspace's core does not take a moved workspace), so this says so and offers the dashboard.
 * An app without KRNL Cloud sign-in shows nothing here. Each part is a settings group of 56 px rows (spec 7,
 * Settings): one line of description, the longer story in a Hint.
 */
export function SettingsCloud({ workspaceId }: { workspaceId: string }) {
  const ctx = useHomesContext();
  if (!ctx || !homesEnabled()) return null;
  return <CloudGroup workspaceId={workspaceId} ctx={ctx} />;
}

type Loaded = { account: CloudAccount | null } | 'unavailable' | null;

/** The address a person recognises: the host alone. */
const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

function CloudGroup({ workspaceId, ctx }: { workspaceId: string; ctx: NonNullable<ReturnType<typeof useHomesContext>> }) {
  const { home, registry, env } = ctx;
  const navigate = useNavigate();
  const [loaded, setLoaded] = useState<Loaded>(null);
  const [loads, setLoads] = useState(0);
  const cloud = cloudAccess(env.bridge);
  useEffect(() => {
    let live = true;
    cloudAccess(env.bridge)
      .account()
      .then((a) => live && setLoaded(a === 'unavailable' ? 'unavailable' : { account: a }))
      .catch(() => live && setLoaded({ account: null }));
    return () => {
      live = false;
    };
  }, [env.bridge, loads]);

  // Nothing until this device has answered: the group is not part of the page's first layout, and an app that cannot
  // sign in to KRNL Cloud shows none of it.
  if (loaded === null || loaded === 'unavailable') return null;
  const account = loaded.account;
  const open = (page: CloudPage, workspace?: string) =>
    void cloud.open(page, workspace).catch((e: unknown) => toast.error(e instanceof Error ? e.message : String(e)));
  const signOut = async () => {
    try {
      await cloud.signOut();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
    setLoads((n) => n + 1);
  };
  const signIn = <CloudSignIn registry={registry} env={env} size="sm" block={false} onSignedIn={() => setLoads((n) => n + 1)} />;

  if (home.authMode === 'cloud' && home.cloudWorkspace) {
    const listed = account?.workspaces.find((w) => w.id === home.cloudWorkspace);
    return (
      <SettingsGroup title="KRNL Cloud" data-testid="cloud-card">
        <SettingsRow icon={Cloud} title={home.name} description={<span className="font-mono">{hostOf(home.endpointUrl)}</span>}>
          <Button variant="secondary" size="sm" onClick={() => open('dashboard')}>
            Open the dashboard
          </Button>
        </SettingsRow>
        <SettingsRow
          title="Plan"
          description={
            <span data-testid="cloud-plan">
              {listed
                ? `${planLabel(listed.plan)} · ${statusLabel(listed.status)}`
                : account
                  ? 'Not listed for this account'
                  : 'Sign in to see it'}
            </span>
          }
          help="Plans and billing live on the KRNL Cloud dashboard."
        >
          {listed?.billing_portal && (
            <Button variant="secondary" size="sm" onClick={() => open('billing', home.cloudWorkspace)}>
              Manage billing
            </Button>
          )}
        </SettingsRow>
        <SettingsRow title="Account" description={account ? account.email : 'Not signed in on this device'}>
          {account ? (
            <Button variant="ghost" size="sm" onClick={() => void signOut()}>
              Sign out
            </Button>
          ) : (
            signIn
          )}
        </SettingsRow>
        <SettingsRow title="Export workspace" description="A copy of everything in it, as one file">
          <Button variant="secondary" size="sm" onClick={() => void navigate(`/w/${workspaceId}/settings/export`)}>
            Export
          </Button>
        </SettingsRow>
      </SettingsGroup>
    );
  }

  if (home.hostType !== 'local') return null;
  return (
    <SettingsGroup title="KRNL Cloud" data-testid="cloud-move-card">
      <SettingsRow
        icon={Cloud}
        title="Move to KRNL Cloud"
        description="Moving in is not open yet. Create a workspace there and open it here"
        help="KRNL Cloud runs a workspace for you, with backups and billing in one place. Moving this computer’s workspaces into it is not open yet; you can move this home to your own server instead."
      >
        {account && (
          <Button variant="secondary" size="sm" onClick={() => open('dashboard')}>
            Open the dashboard
          </Button>
        )}
      </SettingsRow>
      <SettingsRow title="Account" description={account ? `Signed in as ${account.email}` : 'Not signed in on this device'}>
        {account ? (
          <Button variant="ghost" size="sm" onClick={() => void signOut()}>
            Sign out
          </Button>
        ) : (
          signIn
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}
