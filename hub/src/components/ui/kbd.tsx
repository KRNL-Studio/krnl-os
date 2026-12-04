import { cn } from "@/lib/utils"

/*
 * A key cap (spec 3.12): the selected fill under text-2, the pressed fill inside a hint. Inside a filled button
 * (primary is ink, attention is orange) a translucent fill takes the button's colour and text-2 on it read at
 * about 2.2:1, so there the cap is an outline in the button's own text colour and reads as the button does.
 */
const inFilledButton =
  "group-data-filled/button:bg-transparent group-data-filled/button:text-current group-data-filled/button:ring-1 group-data-filled/button:ring-current/40 group-data-filled/button:ring-inset"

function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-xs bg-fill-selected px-1 font-sans text-2xs font-medium text-muted-foreground tabular-nums select-none in-data-[slot=tooltip-content]:bg-fill-pressed [&_svg:not([class*='size-'])]:size-3",
        inFilledButton,
        className
      )}
      {...props}
    />
  )
}

function KbdGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <kbd
      data-slot="kbd-group"
      className={cn("inline-flex items-center gap-1", className)}
      {...props}
    />
  )
}

export { Kbd, KbdGroup }
