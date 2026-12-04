import { NavLink, useLocation } from 'react-router';
import { AppWindow } from 'lucide-react';
import { SidebarMenuSubButton, SidebarMenuSubItem } from '@/components/ui/sidebar';
import { appPageUrl } from './core';
import { useAppPages } from './useAppPages';

/** A project's pinned App Pages in the sidebar, under its own pages. None where the backend has no App Pages. */
export function SidebarAppPages({ workspaceId, projectId }: { workspaceId: string; projectId: string }) {
  const { pathname } = useLocation();
  const pinned = useAppPages(workspaceId, projectId).filter((p) => p.pinned);
  return pinned.map((p) => {
    const to = appPageUrl(p);
    return (
      <SidebarMenuSubItem key={p._id}>
        <SidebarMenuSubButton isActive={pathname === to} render={<NavLink to={to} />}>
          {p.icon ? (
            <span className="flex size-4 shrink-0 items-center justify-center leading-none" aria-hidden>
              {p.icon}
            </span>
          ) : (
            <AppWindow aria-hidden />
          )}
          <span className="truncate">{p.title}</span>
        </SidebarMenuSubButton>
      </SidebarMenuSubItem>
    );
  });
}
