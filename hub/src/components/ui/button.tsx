import { Button as ButtonPrimitive } from "@base-ui/react/button"
import { cva, type VariantProps } from "class-variance-authority"
import { cn } from "@/lib/utils"

/*
 * Buttons (docs/design/kernel-ui-spec.md 3.8). Primary is ink and submits a form or dialog, at most once a screen.
 * Attention is the orange one and answers something waiting on the viewer. Creation actions on working screens are
 * ghost. A hover fill arrives at once and leaves over 100 ms; a press fills to --fill-pressed and does not move.
 * Focus is the one global ring (src/index.css), so no ring classes here.
 */
const primary = "bg-foreground text-background hover:bg-ink-800 active:bg-ink-800"
const secondary =
  "bg-fill-hover text-foreground shadow-raised hover:bg-fill-selected active:bg-fill-pressed aria-expanded:bg-fill-selected"
const danger = "bg-danger-bg text-danger-fg hover:bg-danger-bg/80 active:bg-danger-bg"

const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-colors hover:duration-0 active:duration-0 select-none disabled:pointer-events-none data-disabled:opacity-45 aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        primary,
        attention: "bg-primary-fill text-primary-foreground hover:bg-primary-fill/90 active:bg-primary-fill",
        secondary,
        ghost:
          "text-muted-foreground hover:bg-fill-hover hover:text-foreground active:bg-fill-pressed aria-expanded:bg-fill-selected aria-expanded:text-foreground data-disabled:hover:bg-transparent data-disabled:hover:text-muted-foreground data-disabled:active:bg-transparent",
        danger,
        link: "text-foreground underline-offset-4 hover:underline",
        // Old names, kept until wave 5 moves every caller: default is primary, outline is secondary, destructive is danger.
        default: primary,
        outline: secondary,
        destructive: danger,
      },
      size: {
        default:
          "h-8 gap-1.5 px-3 has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5",
        xs: "h-6 gap-1 px-2 text-xs font-normal has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 gap-1 px-2 has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-9 gap-1.5 px-4 has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3",
        icon: "size-8",
        "icon-xs": "size-6 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-sm": "size-7 [&_svg:not([class*='size-'])]:size-3.5",
        "icon-lg": "size-9",
      },
    },
    defaultVariants: {
      variant: "primary",
      size: "default",
    },
  }
)

const FILLED = new Set<string>(["primary", "default", "attention"])

function Button({
  className,
  variant = "primary",
  size = "default",
  ...props
}: ButtonPrimitive.Props & VariantProps<typeof buttonVariants>) {
  return (
    <ButtonPrimitive
      data-slot="button"
      data-variant={variant}
      // Filled grounds (ink or orange): a Kbd inside draws as an outline in the button's text colour.
      data-filled={FILLED.has(variant ?? "primary") ? "" : undefined}
      className={cn(buttonVariants({ variant, size, className }))}
      // Rendered as a link (render={<Link/>}), it is not a native button.
      nativeButton={props.render ? false : undefined}
      {...props}
      onClick={(event) => {
        // Safari does not focus a tapped button. Controlled dialogs need an
        // opener to return to when their focus trap is released.
        if (props["aria-haspopup"] === "dialog") event.currentTarget.focus({ preventScroll: true })
        props.onClick?.(event)
      }}
    />
  )
}

export { Button, buttonVariants }
