import { keyLabel } from "@/lib/shortcuts"
import { cn } from "@/lib/utils"

/*
 * A key cap (spec 3.12): the selected fill under text-2, the pressed fill inside a hint. Inside a filled button
 * (primary is ink, attention is orange) a translucent fill takes the button's colour and text-2 on it read at
 * about 2.2:1, so there the cap uses the button's own text colour and reads as the button does.
 */
const inFilledButton =
  "group-data-filled/button:bg-transparent group-data-filled/button:text-current"

function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex min-h-(--work-keycap-height) w-fit min-w-(--work-keycap) items-center justify-center gap-1 rounded-xs bg-muted px-1 font-mono text-2xs font-normal text-muted-foreground tabular-nums select-none in-data-[slot=tooltip-content]:bg-fill-pressed [&_svg:not([class*='size-'])]:size-3",
        inFilledButton,
        className
      )}
      {...props}
    />
  )
}

function KbdGroup({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd-group"
      className={cn("inline-flex items-center gap-1 font-mono", className)}
      {...props}
    />
  )
}

/**
 * A shortcut as caps (spec 3.12). Each inner array is one chord pressed together; a second chord is a sequence,
 * shown as "G then I". Keys are named as `lib/shortcuts.ts` names them (`Mod`, `Shift`, `Enter`, `K`) and drawn
 * for this system: ⌘ ⇧ ↵ on a Mac, Ctrl, Shift, Enter elsewhere.
 */
function KbdKeys({ keys, mac, className }: { keys: string[][]; mac?: boolean; className?: string }) {
  return (
    <KbdGroup className={className}>
      {keys.map((chord, i) => (
        <span key={i} className="inline-flex items-center gap-1">
          {i > 0 && <span className="px-0.5 text-2xs text-subtle-foreground">then</span>}
          {chord.map((k) => (
            <Kbd key={k}>{keyLabel(k, mac)}</Kbd>
          ))}
        </span>
      ))}
    </KbdGroup>
  )
}

export { Kbd, KbdGroup, KbdKeys }
