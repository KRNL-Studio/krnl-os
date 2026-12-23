"use client"

import * as React from "react"
import { Command as CommandPrimitive } from "cmdk"
import { SearchIcon, CheckIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { Skeleton, barWidth } from "@/components/ui/skeleton"

/* A list to pick from by typing, on cmdk, inside a popover (Filter, the issue pickers): a 36 px field row and 28 px rows, as a menu.
   Command K is a window of its own (finder.tsx). */

function Command({ className, ...props }: React.ComponentProps<typeof CommandPrimitive>) {
  return (
    <CommandPrimitive
      data-slot="command"
      className={cn("flex size-full flex-col overflow-hidden text-popover-foreground", className)}
      {...props}
    />
  )
}

/** The search field row. `lead` sits before the field (a "New issue" step), `trail` after it (the context chip). */
function CommandInput({
  className,
  lead,
  trail,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input> & { lead?: React.ReactNode; trail?: React.ReactNode }) {
  return (
    <div
      data-slot="command-input-wrapper"
      className="flex h-(--space-lg) shrink-0 items-center gap-2 border-b border-border px-(--space-medium)"
    >
      <SearchIcon aria-hidden className="size-4 shrink-0 text-faint-foreground" />
      {lead}
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn(
          "h-full min-w-0 flex-1 bg-transparent font-sans text-sm text-foreground outline-hidden placeholder:text-faint-foreground disabled:cursor-not-allowed disabled:opacity-(--work-disabled)",
          className
        )}
        {...props}
      />
      {trail}
    </div>
  )
}

/** A step the field row is on ("New issue", "Theme"): a quiet label before the field. */
function CommandStep({ children }: { children: React.ReactNode }) {
  return (
    <span
      data-slot="command-step"
      className="inline-flex h-(--space-xs) shrink-0 items-center rounded-xs bg-fill-selected px-(--space-small) text-xs font-medium text-muted-foreground select-none"
    >
      {children}
    </span>
  )
}

function CommandList({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.List>) {
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        "no-scrollbar max-h-72 min-h-0 scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain p-1 outline-none",
        className
      )}
      {...props}
    />
  )
}

function CommandEmpty({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Empty>) {
  return (
    <CommandPrimitive.Empty
      data-slot="command-empty"
      className={cn("py-8 text-center text-sm text-muted-foreground", className)}
      {...props}
    />
  )
}

/** Rows in the menu's geometry while results are on their way: never a "Searching…" line. */
function CommandLoading({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <CommandPrimitive.Loading label={label} data-slot="command-loading">
      <div aria-hidden>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex h-(--space-sm) items-center gap-3 px-(--space-medium)">
            <Skeleton className="size-4 shrink-0" />
            <Skeleton className="h-2.5" style={{ width: barWidth(i + 1) }} />
          </div>
        ))}
      </div>
    </CommandPrimitive.Loading>
  )
}

function CommandGroup({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Group>) {
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        "p-1 text-foreground **:[[cmdk-group-heading]]:px-(--space-small) **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:h-(--space-sm) **:[[cmdk-group-heading]]:items-center **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-subtle-foreground **:[[cmdk-group-heading]]:select-none",
        className
      )}
      {...props}
    />
  )
}

function CommandItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        "group/command-item relative flex h-(--space-sm) cursor-default items-center gap-2 rounded-md px-(--space-small) text-sm text-foreground outline-hidden select-none",
        "data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-(--work-disabled)",
        "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&>svg]:text-faint-foreground data-selected:[&>svg]:text-foreground",
        "data-selected:**:data-[slot=kbd]:bg-fill-pressed",
        className
      )}
      {...props}
    >
      {children}
      <CheckIcon className="ml-auto hidden size-3.5! group-data-[checked=true]/command-item:block" />
    </CommandPrimitive.Item>
  )
}

/** The row's label: text-1, cut with an ellipsis. */
function CommandLabel({ className, ...props }: React.ComponentProps<"span">) {
  return <span data-slot="command-label" className={cn("min-w-0 truncate", className)} {...props} />
}

/** Context after the label (a project, an issue key): 12 text-3, text-2 on the current row. */
function CommandMeta({ className, ...props }: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="command-meta"
      className={cn(
        "min-w-0 shrink truncate text-xs text-subtle-foreground group-data-selected/command-item:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  Command,
  CommandInput,
  CommandStep,
  CommandList,
  CommandEmpty,
  CommandLoading,
  CommandGroup,
  CommandItem,
  CommandLabel,
  CommandMeta,
}
