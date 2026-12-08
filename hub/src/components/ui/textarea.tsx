import * as React from "react"
import { cn } from "@/lib/utils"

function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex field-sizing-content min-h-16 w-full rounded-md px-3 py-1.5 border border-input bg-card text-base text-foreground transition-colors hover:border-border-strong hover:duration-0 placeholder:text-faint-foreground disabled:cursor-not-allowed disabled:opacity-45 aria-invalid:border-danger-fg aria-invalid:hover:border-danger-fg",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
