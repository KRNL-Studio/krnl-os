"use client"

import * as React from "react"
import { PopoverScope, PopoverSurface, usePopoverAnchor } from "./popover-surface"

/** The same inset applies to both menus and submenus. */
export const menuPopup =
  "z-(--z-layer) max-h-(--available-height) origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-(--work-menu-radius) p-(--work-menu-inset) outline-none"
export const menuMotion =
  "transition-none duration-(--dur-base) ease-out data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-(--dur-fast) data-closed:ease-in"
export const menuRow =
  "relative flex min-h-(--space-sm) cursor-default items-center gap-2 rounded-md px-(--space-small) py-1 text-sm text-popover-foreground outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-(--work-disabled) data-inset:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-faint-foreground focus:[&_svg:not([class*='text-'])]:text-muted-foreground data-highlighted:[&_svg:not([class*='text-'])]:text-muted-foreground"
/** Menu widths (spec 3.10): sm 192, md 240, lg 320, and no others (atlas/no-old-names refuses a w-* class). */
export const menuWidth = { sm: "w-48", md: "w-60", lg: "w-80" } as const

import { Menu as MenuPrimitive } from "@base-ui/react/menu"
import { useIsMobile } from "@/hooks/use-mobile"
import { cn } from "@/lib/utils"
import { ChevronRightIcon, CheckIcon } from "lucide-react"

function DropdownMenu({ ...props }: MenuPrimitive.Root.Props) {
  return <PopoverScope><MenuPrimitive.Root data-slot="dropdown-menu" {...props} /></PopoverScope>
}

function DropdownMenuTrigger({ ref, ...props }: MenuPrimitive.Trigger.Props) {
  return <MenuPrimitive.Trigger ref={usePopoverAnchor(ref)} data-slot="dropdown-menu-trigger" {...props} />
}

function DropdownMenuContent({
  align = "start",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  width,
  className,
  ...props
}: MenuPrimitive.Popup.Props &
  Pick<
    MenuPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset"
  > & { width?: keyof typeof menuWidth }) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        className="isolate z-(--z-layer) outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
      >
        <MenuPrimitive.Popup
          render={<PopoverSurface />}
          data-slot="dropdown-menu-content"
          className={cn(menuPopup, "w-(--anchor-width) min-w-32 data-closed:overflow-hidden", menuMotion, width && menuWidth[width], className)}
          {...props}
        />
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  )
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn(
        "flex h-(--space-sm) items-center px-(--space-small) type-label data-inset:pl-8",
        className
      )}
      {...props}
    />
  )
}

/** An item's own words, which typing its first letters finds it by. Its icon, and the space after that, are not in them. */
function wordsOf(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(wordsOf).join("")
  return React.isValidElement<{ children?: React.ReactNode }>(node) ? wordsOf(node.props.children) : ""
}
const named = (children: React.ReactNode) => wordsOf(children).trim() || undefined

/** The reason stays readable: only what cannot be used is dimmed. */
const whyRow = "flex-col items-stretch gap-0.5 data-disabled:opacity-100"

/** `why`: it cannot be used here, and this says so in a few words. The row is greyed out, with its reason under it. */
function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  why,
  disabled,
  children,
  ...props
}: MenuPrimitive.Item.Props & {
  inset?: boolean
  variant?: "default" | "destructive"
  why?: string
}) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      label={named(children)}
      data-inset={inset}
      data-variant={variant}
      disabled={disabled || !!why}
      className={cn(
        menuRow,
        "group/dropdown-menu-item data-[variant=destructive]:text-destructive data-[variant=destructive]:*:[svg]:text-destructive",
        why && whyRow,
        className
      )}
      {...props}
    >
      {why ? <Unusable why={why}>{children}</Unusable> : children}
    </MenuPrimitive.Item>
  )
}

/** What cannot be used here, over the reason why. */
function Unusable({ why, children }: { why: string; children: React.ReactNode }) {
  return (
    <>
      <span data-slot="menu-unusable" className="flex min-w-0 items-center gap-2 opacity-(--work-disabled)">{children}</span>
      <span data-slot="menu-why" className="text-xs text-subtle-foreground [:has(>svg)+&]:pl-6">{why}</span>
    </>
  )
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      label={named(children)}
      data-inset={inset}
      className={cn(
        menuRow,
        "data-popup-open:bg-fill-selected data-open:bg-fill-selected",
        className
      )}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuPrimitive.SubmenuTrigger>
  )
}

function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 0,
  width,
  className,
  ...props
}: React.ComponentProps<typeof DropdownMenuContent>) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      // The width goes in after w-auto, which would otherwise win over it.
      className={cn("w-auto min-w-24", width && menuWidth[width], className)}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  ...props
}: MenuPrimitive.CheckboxItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.CheckboxItem
      data-slot="dropdown-menu-checkbox-item"
      label={named(children)}
      data-inset={inset}
      className={cn(
        menuRow,
        "pr-8",
        className
      )}
      checked={checked}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-checkbox-item-indicator"
      >
        <MenuPrimitive.CheckboxItemIndicator>
          <CheckIcon
          />
        </MenuPrimitive.CheckboxItemIndicator>
      </span>
      {children}
    </MenuPrimitive.CheckboxItem>
  )
}

function DropdownMenuRadioGroup({ ...props }: MenuPrimitive.RadioGroup.Props) {
  return (
    <MenuPrimitive.RadioGroup
      data-slot="dropdown-menu-radio-group"
      {...props}
    />
  )
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: MenuPrimitive.RadioItem.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.RadioItem
      data-slot="dropdown-menu-radio-item"
      label={named(children)}
      data-inset={inset}
      className={cn(
        menuRow,
        "pr-8",
        className
      )}
      {...props}
    >
      <span
        className="pointer-events-none absolute right-2 flex items-center justify-center"
        data-slot="dropdown-menu-radio-item-indicator"
      >
        <MenuPrimitive.RadioItemIndicator>
          <CheckIcon
          />
        </MenuPrimitive.RadioItemIndicator>
      </span>
      {children}
    </MenuPrimitive.RadioItem>
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: MenuPrimitive.Separator.Props) {
  return (
    <MenuPrimitive.Separator
      data-slot="dropdown-menu-separator"
      className={cn("-mx-(--work-menu-inset) my-1 h-px bg-border", className)}
      {...props}
    />
  )
}

/** A row's keys. A phone has no keyboard to press them on, so no menu shows them there. */
function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  const phone = useIsMobile()
  if (phone) return null
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto text-xs text-subtle-foreground tabular-nums group-focus/dropdown-menu-item:text-muted-foreground group-data-highlighted/dropdown-menu-item:text-muted-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  Unusable,
}
