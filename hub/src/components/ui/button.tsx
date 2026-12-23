import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { Unavailable } from "@/components/Unavailable"
import { useServerReason } from "@/components/serverAction"
import { cn } from "@/lib/utils"

/*
 * Buttons (docs/design/kernel-ui-spec.md 3.8). Primary is ink and submits a form or dialog, at most once a screen.
 * Attention is the orange one and answers something waiting on the viewer. Creation actions on working screens are
 * ghost. A hover fill arrives at once and leaves over 100 ms; a press fills to --fill-pressed and does not move.
 * Focus is the one global ring (src/index.css), so no ring classes here.
 */
const primary = "bg-foreground text-background"
const secondary =
  "bg-muted text-foreground"
const danger = "bg-danger-fg text-(color:--danger-on-solid)"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent cursor-pointer text-sm font-medium wrap-anywhere transition-colors hover:duration-0 active:duration-0 select-none disabled:pointer-events-none disabled:opacity-(--work-disabled) data-disabled:opacity-(--work-disabled) aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary,
        attention: "border-ring bg-primary-fill text-primary-foreground",
        secondary,
        ghost:
          "text-foreground hover:bg-fill-hover hover:text-foreground active:bg-fill-pressed aria-expanded:bg-fill-selected aria-expanded:text-foreground data-disabled:hover:bg-transparent data-disabled:hover:text-foreground data-disabled:active:bg-transparent",
        danger,
        link: "text-foreground underline-offset-4 hover:underline",
      },
      size: {
        default:
          "min-h-(--ui-button) gap-2 px-(--space-medium) py-1 has-data-[icon=inline-end]:pr-(--space-inset) has-data-[icon=inline-start]:pl-(--space-inset)",
        xs: "h-(--space-xs) gap-1 px-(--space-small) text-xs font-normal has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--space-sm) gap-1 px-(--space-small) has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-(--space-lg) gap-1.5 px-(--space-large) has-data-[icon=inline-end]:pr-(--space-medium) has-data-[icon=inline-start]:pl-(--space-medium)",
        icon: "size-(--space-control)",
        "icon-xs": "size-(--space-xs) [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-(--space-sm) [&_svg:not([class*='size-'])]:size-3.5",
        "icon-lg": "size-(--space-lg)",
      },
    },
    defaultVariants: {
      variant: "primary",
      size: "default",
    },
  }
)

const FILLED = new Set<string>(["primary", "attention", "danger"])

function Button({
  className,
  variant = "primary",
  size = "default",
  why,
  requiresServer,
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants> & {
  /** Form submissions save to the open home unless marked as local. */
  requiresServer?: boolean
  why?: string
}) {
  const reason = useServerReason()
  const blocked = why ?? ((requiresServer ?? props.type === "submit") ? reason : undefined)
  const control = (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      // Filled grounds (ink, danger or orange): keycaps inherit the text colour.
      data-filled={FILLED.has(variant ?? "primary") ? "" : undefined}
      className={cn(buttonVariants({ variant, size, className }))}
      // Rendered as a link (render={<Link/>}), it is not a native button.
      nativeButton={props.render ? false : undefined}
      {...props}
      {...(blocked && { disabled: true, focusableWhenDisabled: true, "aria-description": blocked })}
      onClick={(event) => {
        // Safari does not focus a tapped button. Controlled dialogs need an
        // opener to return to when their focus trap is released.
        if (props["aria-haspopup"] === "dialog") event.currentTarget.focus({ preventScroll: true })
        props.onClick?.(event)
      }}
    />
  )
  return blocked ? <Unavailable why={blocked} passing={!why}>{control}</Unavailable> : control
}

export { Button, buttonVariants }
