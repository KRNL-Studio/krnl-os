"use client"

import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox"
import { cn } from "@/lib/utils"
import { CheckIcon, MinusIcon } from "lucide-react"

function Checkbox({ className, ...props }: CheckboxPrimitive.Root.Props) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "peer relative flex size-(--work-choice) shrink-0 cursor-default items-center justify-center rounded-xs border border-muted-foreground bg-transparent transition-colors group-has-disabled/field:opacity-(--work-disabled) after:absolute after:-inset-x-3 after:-inset-y-2 hover:border-foreground active:bg-fill-pressed data-disabled:opacity-(--work-disabled) disabled:cursor-not-allowed disabled:opacity-(--work-disabled) aria-invalid:border-danger-fg aria-invalid:hover:border-danger-fg data-indeterminate:border-foreground data-indeterminate:bg-foreground data-indeterminate:text-background data-checked:border-foreground data-checked:bg-foreground data-checked:text-background",
        className
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator
        data-slot="checkbox-indicator"
        className="grid place-content-center text-current transition-none [&>svg]:size-3 [&>svg]:stroke-2"
      >
        <CheckIcon className="in-data-indeterminate:hidden" />
        <MinusIcon className="hidden in-data-indeterminate:block" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  )
}

export { Checkbox }
