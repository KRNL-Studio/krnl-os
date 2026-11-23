import { SettingsSection } from './SettingsSection';

/** The native shell injects the profile into its own window before this page runs. */
export function WalkProfileAccount() {
  if (typeof window === 'undefined') return null;
  const profile = (window as { __KRNL_LOCAL__?: { walkProfile?: string } }).__KRNL_LOCAL__?.walkProfile;
  if (!profile) return null;
  return (
    <SettingsSection title="Account">
      <p className="text-base">Walk profile {profile}</p>
    </SettingsSection>
  );
}
