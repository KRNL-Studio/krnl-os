import { cn } from "@/lib/utils"
import type { ListDensity } from "./list-row"

/*
 * Skeletons (docs/design/kernel-ui-spec.md 3.13): a bar on --fill-selected that pulses from 1 to 0.5. Text bars are
 * 10 px for 13 px text, and their widths come from the row index (40, 55, 70, 85%), never at random.
 *
 * ListSkeleton and PageSkeleton are contracts from wave 2.0 with a plain fallback; wave 2c owns this file.
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("animate-pulse rounded-xs bg-fill-selected", className)}
      {...props}
    />
  )
}

const WIDTHS = ["40%", "55%", "70%", "85%"]
const ROW_HEIGHT: Record<ListDensity, string> = { compact: "h-8", default: "h-9", "two-line": "h-13" }

/** The width of row `i`'s text bar. */
export const barWidth = (i: number) => WIDTHS[i % WIDTHS.length]

type ListSkeletonProps = { density?: ListDensity; rows?: number; className?: string }

/** Rows in ListRow's geometry: the gutter, one lead cell and a title bar. */
function ListSkeleton({ density = "default", rows = 8, className }: ListSkeletonProps) {
  return (
    <div data-slot="list-skeleton" aria-hidden className={cn("flex flex-col", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={cn("flex items-center gap-3 pr-3 pl-5", ROW_HEIGHT[density])}>
          <Skeleton className="size-4 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-2.5" style={{ width: barWidth(i) }} />
            {density === "two-line" && <Skeleton className="h-2" style={{ width: barWidth(i + 2) }} />}
          </div>
        </div>
      ))}
    </div>
  )
}

export type PageSkeletonKind = "list" | "record" | "doc" | "settings"

/** The body of a page while it loads. The real PageHeader is always rendered above it. */
function PageSkeleton({ kind, className }: { kind: PageSkeletonKind; className?: string }) {
  if (kind === "list") return <ListSkeleton className={className} />
  return (
    <div data-slot="page-skeleton" data-kind={kind} aria-hidden className={cn("flex flex-col gap-3 px-6 pt-6", className)}>
      <Skeleton className={kind === "doc" ? "h-6 w-1/2" : "h-5 w-2/5"} />
      {Array.from({ length: kind === "settings" ? 4 : 6 }, (_, i) => (
        <Skeleton key={i} className="h-2.5" style={{ width: barWidth(i + 3) }} />
      ))}
    </div>
  )
}

export { Skeleton, ListSkeleton, PageSkeleton }
