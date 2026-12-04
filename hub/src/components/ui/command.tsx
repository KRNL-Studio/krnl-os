"use client"

import * as React from "react"
import { Command as CommandPrimitive } from "cmdk"
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog"
import { SearchIcon, CheckIcon, XIcon } from "lucide-react"
import { cn } from "@/lib/utils"
import { dialogMotion, scrimClass } from "@/components/ui/dialog"
import { Kbd } from "@/components/ui/kbd"
import { Skeleton, barWidth } from "@/components/ui/skeleton"
import { ShortcutKeys } from "@/components/Hint"
import type { ShortcutId } from "@/lib/shortcuts"

/*
 * Command lists on cmdk (docs/design/kernel-ui-spec.md 3.10 and 4.5). Two sizes share every part:
 * - `default`, inside a popover (Filter, the issue pickers): a 36 px field row, 28 px rows, as a menu.
 * - `lg`, the command menu: a 48 px field row with 15 px text, 40 px rows, a 36 px footer of key hints.
 * Icons rest at text-4 and context at text-3; on the current row both lift (2.2), the icon to text-1.
 */

type Size = "default" | "lg"
const SizeContext = React.createContext<Size>("default")

function Command({
  className,
  size = "default",
  ...props
}: React.ComponentProps<typeof CommandPrimitive> & { size?: Size }) {
  return (
    <SizeContext.Provider value={size}>
      <CommandPrimitive
        data-slot="command"
        data-size={size}
        className={cn(
          "flex size-full flex-col overflow-hidden bg-popover text-popover-foreground",
          className
        )}
        {...props}
      />
    </SizeContext.Provider>
  )
}

/**
 * The command menu's window: 640 wide (the screen less 16 a side below 680), its top at 12% of the screen and never
 * nearer than 48, radius 12, the overlay behind it. No close button: Escape closes. A phone shows it full screen
 * (mobile.css, section 2f).
 */
function CommandDialog({
  title,
  description,
  children,
  className,
  ...props
}: Omit<DialogPrimitive.Root.Props, "children"> & {
  title: string
  description?: string
  className?: string
  children: React.ReactNode
}) {
  return (
    <DialogPrimitive.Root data-slot="command-root" {...props}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          data-slot="command-overlay"
          className={cn(
            scrimClass,
            "transition-none duration-(--dur-slow) ease-out data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-(--dur-fast) data-closed:ease-in"
          )}
        />
        <DialogPrimitive.Popup
          data-slot="command-dialog"
          className={cn(
            "fixed top-[max(3rem,12vh)] left-1/2 z-(--z-layer) flex max-h-[min(34rem,calc(100dvh-max(3rem,12vh)-2rem))] w-160 max-w-[calc(100vw-2rem)] -translate-x-1/2 flex-col overflow-hidden rounded-2xl bg-popover text-popover-foreground shadow-float outline-none",
            dialogMotion,
            className
          )}
        >
          <DialogPrimitive.Title className="sr-only">{title}</DialogPrimitive.Title>
          {description && <DialogPrimitive.Description className="sr-only">{description}</DialogPrimitive.Description>}
          {children}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

/** The search field row. `lead` sits before the field (a "New issue" step), `trail` after it (the context chip). */
function CommandInput({
  className,
  lead,
  trail,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Input> & { lead?: React.ReactNode; trail?: React.ReactNode }) {
  const size = React.useContext(SizeContext)
  return (
    <div
      data-slot="command-input-wrapper"
      className={cn(
        "flex shrink-0 items-center border-b border-border",
        size === "lg" ? "h-12 gap-3 px-4" : "h-9 gap-2 px-3"
      )}
    >
      <SearchIcon aria-hidden className="size-4 shrink-0 text-faint-foreground" />
      {lead}
      <CommandPrimitive.Input
        data-slot="command-input"
        className={cn(
          "h-full min-w-0 flex-1 bg-transparent font-sans text-foreground outline-hidden placeholder:text-faint-foreground disabled:cursor-not-allowed disabled:opacity-45",
          size === "lg" ? "text-md" : "text-sm",
          className
        )}
        {...props}
      />
      {trail}
    </div>
  )
}

/** A removable chip in the field row: the place the menu was opened from ("in Website relaunch"). */
function CommandChip({
  children,
  onRemove,
  removeLabel,
}: {
  children: React.ReactNode
  onRemove: () => void
  removeLabel: string
}) {
  return (
    <span
      data-slot="command-chip"
      className="inline-flex h-6 max-w-48 shrink-0 items-center gap-1.5 rounded-md border border-border-strong pl-2 text-xs text-muted-foreground select-none"
    >
      <span className="truncate">{children}</span>
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        className="grid size-6 shrink-0 place-items-center rounded-r-md text-faint-foreground hover:bg-fill-hover hover:text-foreground hover:duration-0"
      >
        <XIcon className="size-3.5" />
      </button>
    </span>
  )
}

/**
 * "Cancel" at the end of the field row, on a phone only (mobile.css, section 2f). A phone has no Escape key and the
 * full-screen sheet covers the overlay, so without it the menu could not be closed. The desktop menu has no close
 * button (spec 4.5).
 */
function CommandClose({ children = "Cancel" }: { children?: React.ReactNode }) {
  return (
    <DialogPrimitive.Close
      data-slot="command-close"
      className="hidden h-11 shrink-0 items-center px-1 text-sm text-muted-foreground select-none"
    >
      {children}
    </DialogPrimitive.Close>
  )
}

/** A step the field row is on ("New issue", "Theme"): a quiet label before the field. */
function CommandStep({ children }: { children: React.ReactNode }) {
  return (
    <span
      data-slot="command-step"
      className="inline-flex h-6 shrink-0 items-center rounded-xs bg-fill-selected px-2 text-xs font-medium text-muted-foreground select-none"
    >
      {children}
    </span>
  )
}

function CommandList({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.List>) {
  const size = React.useContext(SizeContext)
  return (
    <CommandPrimitive.List
      data-slot="command-list"
      className={cn(
        "no-scrollbar min-h-0 overflow-x-hidden overflow-y-auto overscroll-contain outline-none",
        size === "lg" ? "flex-1 scroll-py-2 px-2 pb-2" : "max-h-72 scroll-py-1 p-1",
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
  const size = React.useContext(SizeContext)
  return (
    <CommandPrimitive.Loading label={label} data-slot="command-loading">
      <div aria-hidden className={size === "lg" ? "pt-2" : undefined}>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className={cn("flex items-center gap-3 px-3", size === "lg" ? "h-10" : "h-7")}>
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
  const size = React.useContext(SizeContext)
  return (
    <CommandPrimitive.Group
      data-slot="command-group"
      className={cn(
        "text-foreground **:[[cmdk-group-heading]]:flex **:[[cmdk-group-heading]]:h-7 **:[[cmdk-group-heading]]:items-center **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-medium **:[[cmdk-group-heading]]:text-subtle-foreground **:[[cmdk-group-heading]]:select-none",
        size === "lg"
          ? "pt-2 **:[[cmdk-group-heading]]:px-3"
          : "p-1 **:[[cmdk-group-heading]]:px-2",
        className
      )}
      {...props}
    />
  )
}

function CommandSeparator({
  className,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Separator>) {
  return (
    <CommandPrimitive.Separator
      aria-hidden="true"
      role="presentation"
      data-slot="command-separator"
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

function CommandItem({
  className,
  children,
  ...props
}: React.ComponentProps<typeof CommandPrimitive.Item>) {
  const size = React.useContext(SizeContext)
  return (
    <CommandPrimitive.Item
      data-slot="command-item"
      className={cn(
        "group/command-item relative flex cursor-default items-center rounded-md text-sm text-foreground outline-hidden select-none",
        size === "lg" ? "h-10 gap-3 px-3" : "h-7 gap-2 px-2",
        "data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-45 data-selected:bg-fill-selected",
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

/** The keys at the right of a row: a shortcut from lib/shortcuts.ts, or a word for a row with none. */
function CommandShortcut({
  className,
  shortcut,
  children,
  ...props
}: React.ComponentProps<"span"> & { shortcut?: ShortcutId }) {
  return (
    <span
      data-slot="command-shortcut"
      className={cn("ml-auto flex shrink-0 items-center pl-3", className)}
      {...props}
    >
      {shortcut ? <ShortcutKeys id={shortcut} /> : children}
    </span>
  )
}

/** The footer of key hints: 36 px, a hairline above, 12 text-3. */
function CommandFooter({ hints }: { hints: { keys: string[]; label: string }[] }) {
  return (
    <div
      data-slot="command-footer"
      className="flex h-9 shrink-0 items-center justify-end gap-4 border-t border-border px-4 text-xs text-subtle-foreground select-none"
    >
      {hints.map((h) => (
        <span key={h.label} className="inline-flex items-center gap-1.5">
          {h.keys.map((k) => (
            <Kbd key={k}>{k}</Kbd>
          ))}
          {h.label}
        </span>
      ))}
    </div>
  )
}

export {
  Command,
  CommandDialog,
  CommandInput,
  CommandChip,
  CommandClose,
  CommandStep,
  CommandList,
  CommandEmpty,
  CommandLoading,
  CommandGroup,
  CommandItem,
  CommandLabel,
  CommandMeta,
  CommandShortcut,
  CommandFooter,
  CommandSeparator,
}
