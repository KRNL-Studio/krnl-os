import { Link } from 'react-router';
import { AuthFrame, AuthHeading } from '@/shell/AuthFrame';
import { SettingsBackup } from './SettingsBackup';

export function RestorePage() {
  return (
    <AuthFrame className="max-w-md">
      <AuthHeading title="Restore your workspace" mark={false}>
        Use the recovery kit you saved when you turned on backup.
      </AuthHeading>
      <div className="mt-6">
        <SettingsBackup surface="restore" />
      </div>
      <Link className="text-base underline underline-offset-4" to="/settings">Device settings</Link>
    </AuthFrame>
  );
}
