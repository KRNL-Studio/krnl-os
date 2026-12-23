import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { errorText } from '@/lib/errors';
import { useTheme } from '@/lib/theme';
import { isAdmin, useShellActions, useWorkspace } from '@/shell/workspace';
import type { AppearanceChoice } from '@/theme/contract';
import { MOVEMENTS, movementOf, SPACES, THEMES } from '@/theme/options';
import { SettingsGroup, SettingsRow } from './SettingsSection';

const nameOf = (value: AppearanceChoice) =>
  value.custom?.name ?? THEMES.find((t) => t.value === (value.mode === 'system' ? 'system' : value.themeId))?.label;

/** All of a choice but the CSS in it, which others get only in part. */
const looks = (value: AppearanceChoice) => JSON.stringify(value, (key, part: unknown) => (key === 'css' || key === 'rules' ? undefined : part));

function describe(value: AppearanceChoice) {
  const motion = value.motion ?? value.custom?.values.motion;
  const movement = motion && movementOf(motion);
  return [
    nameOf(value),
    `${SPACES.find((s) => s.value === value.density)?.label} space`,
    movement !== 'standard' && motion && `${MOVEMENTS.find((m) => m.value === movement)?.label ?? 'Their own'} movement`,
  ]
    .filter(Boolean)
    .join(', ');
}

/** Whose look this is, and who else gets it. The look itself is chosen in Make it yours. */
export function Appearance() {
  const w = useWorkspace();
  const { tune } = useShellActions();
  const { choice, source, setDeviceOnly, account } = useTheme();
  const save = useMutation(api.appearance.setWorkspace);
  const workspace = account?.workspace;
  const same = workspace && looks(workspace) === looks(choice);
  async function setDefault(value: AppearanceChoice | null) {
    try {
      // The CSS someone wrote for themselves stays theirs. Its plain part goes along.
      const custom = value?.custom?.own && (await import('@/theme/made/share')).shareable(value.custom);
      await save({ workspaceId: w.workspace._id, value: custom ? { ...value, custom } : value });
    } catch (e) {
      toast.error(errorText(e));
    }
  }
  return (
    <SettingsGroup>
      <SettingsRow title="Theme" description={nameOf(choice)} wide>
        {source === 'personal' && (
          <Button variant="ghost" onClick={() => account?.save?.(null)}>
            {workspace ? 'Use the workspace’s' : 'Start again'}
          </Button>
        )}
        <Button variant="secondary" aria-haspopup="dialog" onClick={tune}>
          Make it yours
        </Button>
      </SettingsRow>
      <SettingsRow title="Use this look on every device" description="Turn it off to keep this one different" htmlFor="every-device">
        <Switch id="every-device" checked={source !== 'device'} onCheckedChange={(on) => setDeviceOnly(!on)} />
      </SettingsRow>
      {account && !account.loading && isAdmin(w) && (
        <SettingsRow
          title="Start new people with this look"
          description={workspace && !same ? `They start with ${describe(workspace)}` : 'They can change it'}
          htmlFor="start-with"
        >
          {workspace && !same && (
            <Button requiresServer variant="ghost" onClick={() => void setDefault(choice)}>
              Use mine
            </Button>
          )}
          <Switch requiresServer id="start-with" checked={!!workspace} onCheckedChange={(on) => void setDefault(on ? choice : null)} />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
