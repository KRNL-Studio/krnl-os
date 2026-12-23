import * as React from 'react';
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { dialogMotion, dialogWidth, scrimClass } from '@/components/ui/dialog';

/**
 * A question that must be answered before anything else: delete, remove, disconnect, release.
 * Unlike Dialog, a click outside does not dismiss it; Escape and Cancel do.
 * It shares Dialog's slots, so it looks the same and takes the same phone sheet (src/mobile.css).
 */
function AlertDialog(props: AlertDialogPrimitive.Root.Props) {
  return <AlertDialogPrimitive.Root data-slot="alert-dialog" {...props} />;
}

function AlertDialogContent({ className, children, ...props }: AlertDialogPrimitive.Popup.Props) {
  return (
    <AlertDialogPrimitive.Portal>
      <AlertDialogPrimitive.Backdrop
        data-slot="dialog-overlay"
        className={cn(scrimClass, 'transition-none duration-(--dur-slow) ease-out data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 data-closed:duration-(--dur-fast) data-closed:ease-in')}
      />
      <AlertDialogPrimitive.Popup
        data-guard
        data-slot="dialog-content"
        data-variant="alert"
        className={cn(
          'fixed top-1/2 left-1/2 z-(--z-layer) grid max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto rounded-2xl bg-popover p-5 text-base text-popover-foreground shadow-float outline-none',
          dialogWidth.sm,
          dialogMotion,
          className,
        )}
        {...props}
      >
        {children}
      </AlertDialogPrimitive.Popup>
    </AlertDialogPrimitive.Portal>
  );
}

function AlertDialogHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return <div data-slot="dialog-header" className={cn('flex flex-col gap-2', className)} {...props} />;
}

function AlertDialogFooter({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="dialog-footer"
      // Its buttons are what the reader presses next, so toasts keep clear of it (src/shell/toastRoom.ts).
      data-toast-clear
      className={cn(
        'sticky -bottom-5 z-10 -mx-5 -mb-5 flex flex-col-reverse gap-2 rounded-b-2xl border-t bg-popover px-5 py-4 sm:flex-row sm:justify-end',
        className,
      )}
      {...props}
    />
  );
}

function AlertDialogTitle({ className, ...props }: AlertDialogPrimitive.Title.Props) {
  return (
    <AlertDialogPrimitive.Title
      data-slot="dialog-title"
      className={cn('text-md font-semibold', className)}
      {...props}
    />
  );
}

function AlertDialogDescription({ className, ...props }: AlertDialogPrimitive.Description.Props) {
  return (
    <AlertDialogPrimitive.Description
      data-slot="dialog-description"
      className={cn('text-base text-muted-foreground', className)}
      {...props}
    />
  );
}

/** Closes the dialog with nothing done. */
function AlertDialogCancel({ children = 'Cancel', ...props }: React.ComponentProps<typeof Button>) {
  return (
    <AlertDialogPrimitive.Close render={<Button variant="ghost" {...props} />}>{children}</AlertDialogPrimitive.Close>
  );
}

export {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
};
