import * as React from "react"
import { Input as InputPrimitive } from "@base-ui/react/input"
import { cn } from "@/lib/utils"

function Input({ className, type, ...props }: React.ComponentProps<"input">) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      className={cn(
        "h-(--space-control) w-full min-w-0 rounded-md px-(--space-medium) py-1 border border-input bg-background text-base text-foreground transition-colors hover:border-muted-foreground hover:duration-0 focus:border-foreground focus:duration-0 placeholder:text-faint-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-(--work-disabled) aria-invalid:border-danger-fg aria-invalid:hover:border-danger-fg file:inline-flex file:h-(--space-xs) file:border-0 file:bg-transparent file:text-base file:font-medium file:text-foreground",
        className
      )}
      {...props}
    />
  )
}

export { Input }
