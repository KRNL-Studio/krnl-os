import * as React from 'react';
import { useIsMobile } from '@/hooks/use-mobile';
import { shellShortcut } from '@/lib/keys';
import { cn } from '@/lib/utils';

// ⌘\ (lib/shortcuts.ts, sidebar.toggle): ⌘B is bold wherever text is edited.
const SIDEBAR_KEYBOARD_SHORTCUT = '\\';

type SidebarContextProps = {
  /** Whether the sidebar keeps its words beside its icons. */
  open: boolean;
  /** A phone has a bar in place of the sidebar, so there is nothing to toggle. */
  isMobile: boolean;
  toggleSidebar: () => void;
};

const SidebarContext = React.createContext<SidebarContextProps | null>(null);

function useSidebar() {
  const context = React.useContext(SidebarContext);
  if (!context) throw new Error('useSidebar must be used within a SidebarProvider.');
  return context;
}

/** The signed-in window: the frame's colours for everything in it, and whether the sidebar is open to words. */
function SidebarProvider({
  open: openProp,
  onOpenChange,
  className,
  ...props
}: React.ComponentProps<'div'> & { open?: boolean; onOpenChange?: (open: boolean) => void }) {
  const isMobile = useIsMobile();
  const [own, setOwn] = React.useState(false);
  const open = openProp ?? own;
  const toggleSidebar = React.useCallback(() => {
    if (isMobile) return;
    setOwn(!open);
    onOpenChange?.(!open);
  }, [isMobile, open, onOpenChange]);

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shellShortcut(event, SIDEBAR_KEYBOARD_SHORTCUT)) toggleSidebar();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [toggleSidebar]);

  const value = React.useMemo(() => ({ open, isMobile, toggleSidebar }), [open, isMobile, toggleSidebar]);
  return (
    <SidebarContext.Provider value={value}>
      <div data-slot="sidebar-wrapper" data-surface="frame" className={cn('flex min-h-svh w-full', className)} {...props} />
    </SidebarContext.Provider>
  );
}

/** The page's own part of the window. */
function SidebarInset({ className, ...props }: React.ComponentProps<'main'>) {
  return (
    <main
      data-slot="sidebar-inset"
      data-surface="page"
      className={cn('relative flex w-full flex-1 flex-col bg-background', className)}
      {...props}
    />
  );
}

export { SidebarInset, SidebarProvider, useSidebar };
