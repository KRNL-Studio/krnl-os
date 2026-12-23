import * as React from "react"
import { cn } from "@/lib/utils"

/**
 * A text area. `field` (default) is the framed field, as Input is. `bare` has no frame of its own, for a field that sits
 * inside a box which frames it (the chat and comment composers): that box takes `data-field-frame`, and draws the one
 * focus ring for it (index.css, spec 2.10).
 */
function Textarea({ className, variant = "field", ...props }: React.ComponentProps<"textarea"> & { variant?: "field" | "bare" }) {
  return (
    <textarea
      data-slot="textarea"
      data-variant={variant}
      className={cn(
        variant === "bare"
          ? "block w-full resize-none bg-transparent text-base text-foreground placeholder:text-faint-foreground disabled:cursor-not-allowed"
          : "flex field-sizing-content min-h-16 w-full rounded-md px-(--space-medium) py-1.5 border border-input bg-background text-base text-foreground transition-colors hover:border-muted-foreground hover:duration-0 focus:border-foreground focus:duration-0 placeholder:text-faint-foreground disabled:cursor-not-allowed disabled:opacity-(--work-disabled) aria-invalid:border-danger-fg aria-invalid:hover:border-danger-fg",
        className
      )}
      {...props}
    />
  )
}

export { Textarea }
