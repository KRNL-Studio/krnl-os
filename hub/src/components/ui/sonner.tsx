"use client"

import { useTheme } from "@/lib/theme"
import { Toaster as Sonner, type ToasterProps } from "sonner"
import { CircleCheckIcon, InfoIcon, TriangleAlertIcon, OctagonXIcon, Loader2Icon } from "lucide-react"

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme()

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      icons={{
        success: (
          <CircleCheckIcon className="size-4" />
        ),
        info: (
          <InfoIcon className="size-4" />
        ),
        warning: (
          <TriangleAlertIcon className="size-4" />
        ),
        error: (
          <OctagonXIcon className="size-4" />
        ),
        loading: (
          <Loader2Icon className="size-4 animate-spin" />
        ),
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--popover-foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius-lg)",
          "--width": "360px",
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
