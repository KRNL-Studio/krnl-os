import { PopoverScope, PopoverSurface, usePopoverAnchor } from "./popover-surface"
import { Popover as PopoverPrimitive } from "@base-ui/react/popover"
import { cn } from "@/lib/utils"

function Popover({ ...props }: PopoverPrimitive.Root.Props) {
  return <PopoverScope><PopoverPrimitive.Root data-slot="popover" {...props} /></PopoverScope>
}

function PopoverTrigger({ ref, ...props }: PopoverPrimitive.Trigger.Props) {
  return <PopoverPrimitive.Trigger ref={usePopoverAnchor(ref)} data-slot="popover-trigger" {...props} />
}

function PopoverContent({
  className,
  align = "center",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  ...props
}: PopoverPrimitive.Popup.Props &
  Pick<
    PopoverPrimitive.Positioner.Props,
    "align" | "alignOffset" | "side" | "sideOffset"
  >) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-(--z-layer)"
      >
        <PopoverPrimitive.Popup
          render={<PopoverSurface />}
          data-slot="popover-content"
          className={cn(
            "z-(--z-layer) flex w-72 origin-(--transform-origin) flex-col gap-2 rounded-(--work-menu-radius) p-3 text-base outline-hidden transition-none duration-(--dur-base) ease-out data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-(--dur-fast) data-closed:ease-in",
            className
          )}
          {...props}
        />
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  )
}

export {
  Popover,
  PopoverContent,
  PopoverTrigger,
}
