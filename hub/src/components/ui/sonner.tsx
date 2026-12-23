"use client"

import { WorkingIcon } from '@/components/WorkingIcon';
import { useTheme } from "@/lib/theme"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon } from "lucide-react"

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme, resolvedTheme } = useTheme()

  return (
    <Sonner
      theme={theme === "system" ? "system" : resolvedTheme}
      className="toaster group"
      // Left out, it is read off the page's computed style, and so the whole page is styled at each render.
      dir="ltr"
      // A 16 px icon (spec 3.17): the success check in teal, an error in the danger hue, a warning in its own; a
      // status hue only ever inside a glyph (2.5).
      icons={{
        success: (
          <CircleCheckIcon className="size-4 text-success-fg" />
        ),
        info: (
          <InfoIcon className="size-4 text-info-fg" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4 text-warning-fg" />
        ),
        error: (
          <OctagonXIcon className="size-4 text-danger-fg" />
        ),
        loading: (
          <WorkingIcon className="size-4" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius-lg)",
          "--width": "360px",
          // Sonner's own stylesheet sets the system face on the list; toasts are in Geist like the rest (2.8).
          fontFamily: "var(--font-sans)",
          // Above dialogs and menus, under tooltips (spec 2.11).
          zIndex: "var(--z-toast)",
        } as React.CSSProperties
      }
      toastOptions={{
        classNames: {
          // Popover ground, radius 8, the float shadow, 12 px in, 13/400 (spec 3.17).
          toast: "cn-toast shadow-float! p-3! text-sm! font-normal",
          // The one action ("Undo", "Open") is a ghost xs button (spec 3.17), not sonner's ink fill. On a phone it
          // keeps a 44 px target with a 36 px face (touch-face, src/mobile.css).
          actionButton:
            "touch-face h-6! bg-transparent! bg-clip-padding px-2! text-xs! font-medium! text-foreground! transition-colors hover:bg-fill-hover! active:bg-fill-pressed!",
        },
      }}
      {...props}
    />
  )
}

export { Toaster }
