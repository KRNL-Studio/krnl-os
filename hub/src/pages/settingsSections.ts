import { isAdmin, isCloudGuest, type WorkspaceData } from '@/shell/workspace';

/** Find and Settings offer the same sections. Older names still find their new home. */
export function settingsSections(w: WorkspaceData, local: boolean): { key: string; label: string; also?: string }[] {
  const guest = isCloudGuest(w);
  const admin = isAdmin(w);
  return [
    { key: 'you', label: 'You', also: 'general profile name email' },
    { key: 'look', label: 'Look', also: 'appearance theme art' },
    { key: 'people', label: 'People', also: w.cloudPlan && !guest ? 'members sharing help support visit KRNL Studio' : 'members sharing' },
    { key: 'rules', label: 'Rules', also: 'working rules triage', hide: guest },
    { key: 'devices', label: 'Devices', also: admin ? 'keys connectors' : undefined },
    { key: 'plan', label: 'Plan', also: 'cloud billing', hide: !local && !(admin && w.cloudPlan) },
    { key: 'data', label: 'Your data', also: guest ? undefined : 'export import backups' },
  ].filter((section) => !section.hide);
}
