import { useState, type ReactElement } from 'react';
import { useNavigate } from 'react-router';
import { Keyboard, Link2, ListOrdered, LogOut, Settings, SlidersHorizontal } from 'lucide-react';
import { useAuth } from '@/auth';
import { ShortcutKeys } from '@/components/Hint';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MenuSheet, tidyMenu, type MenuItemSpec } from '@/components/ui/context-menu';
import { useIsMobile } from '@/hooks/use-mobile';
import { useLocality } from './locality';
import { useShellActions, type WorkspaceData } from './workspace';

/**
 * The account menu, under your own picture: Settings, Your AIs, Make it yours, Keyboard shortcuts, the order of the sidebar, and
 * Sign out only when hosted: a local workspace has no one to sign out to. On a phone it opens as a bottom sheet.
 *
 * Settings stays here though the sidebar has a row for it: this menu opens over that row, and it is the first place many people look.
 */
export function AccountMenu({
  data,
  trigger,
  children,
  onOpenChange,
}: {
  data: WorkspaceData;
  trigger: ReactElement;
  children: React.ReactNode;
  onOpenChange?: (open: boolean) => void;
}) {
  const { signOut } = useAuth();
  const { openShortcuts, arrange, tune } = useShellActions();
  const local = useLocality() === 'local';
  const navigate = useNavigate();
  const base = `/w/${data.workspace._id}`;
  const places = [
    { id: 'settings', label: 'Settings', icon: Settings, onSelect: () => void navigate(`${base}/settings`) },
    { id: 'agents', label: 'Your AIs', icon: Link2, onSelect: () => void navigate(`${base}/agents`) },
    { id: 'look', label: 'Make it yours', icon: SlidersHorizontal, onSelect: tune },
    { id: 'shortcuts', label: 'Keyboard shortcuts', icon: Keyboard, onSelect: openShortcuts },
    { id: 'arrange', label: 'Arrange the sidebar', icon: ListOrdered, onSelect: arrange },
  ];
  const items: MenuItemSpec[] = tidyMenu([
    ...places,
    ...(local
      ? []
      : [{ separator: true } as const, { id: 'sign-out', label: 'Sign out', icon: LogOut, onSelect: () => void signOut() }]),
  ]);
  const asSheet = useIsMobile();
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  return (
    <>
      <DropdownMenu
        open={open}
        onOpenChange={(v) => {
          if (v && asSheet) return setSheet(true);
          setOpen(v);
          onOpenChange?.(v);
        }}
      >
        {/* The visible name leads the spoken one, so "click Rohan" works by voice (WCAG 2.5.3). */}
        <DropdownMenuTrigger render={trigger} aria-label={`${data.me.name}: account and settings`}>
          {children}
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" align="start" width="md">
          {places.map(({ id, label, icon: Icon, onSelect }) => (
            <DropdownMenuItem key={id} onClick={onSelect}>
              <Icon aria-hidden /> {label}
              {id === 'shortcuts' && (
                <DropdownMenuShortcut>
                  <ShortcutKeys id="shortcuts.open" />
                </DropdownMenuShortcut>
              )}
            </DropdownMenuItem>
          ))}
          {!local && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => signOut()}>
                <LogOut aria-hidden /> Sign out
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {asSheet && <MenuSheet title="Account" items={items} open={sheet} onOpenChange={setSheet} />}
    </>
  );
}
