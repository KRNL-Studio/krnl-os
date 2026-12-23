import { rowHeight, workDensity } from "@/theme/density"
import type { CSSProperties, ReactNode } from "react"
import { cn } from "@/lib/utils"
import type { ListDensity, ListLayout } from "./list-row"
import "./states.css"

/*
 * Skeletons (docs/design/kernel-ui-spec.md 3.13). A bar is --radius-xs on --muted and pulses from 1 to 0.5
 * over --dur-pulse. Text bars are 10 px for 13 px text, and their widths come from the row index (40, 55, 70, 85%),
 * never at random, so a list does not shimmer into a different shape on every render.
 *
 * Each skeleton draws the final layout: ListSkeleton is ListRow's geometry (gutter, lead cells, title, trailing
 * cells) at the same heights per density, and PageSkeleton is a page body below the real PageHeading.
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="skeleton" className={cn("skeleton rounded-xs bg-muted", className)} {...props} />
}

const WIDTHS = ["40%", "55%", "70%", "85%"]

/** The width of row `i`'s text bar. */
export const barWidth = (i: number) => WIDTHS[i % WIDTHS.length]

/** Bars sized to the text they stand for: 10 px for 13 px text (3.13), and the same ratio for the other steps. */
const BAR = { xs: "h-2.25", sm: "h-2.5", md: "h-3", lg: "h-3.5", xl: "h-4", "2xl": "h-5.5" } as const
type BarSize = keyof typeof BAR

/** A text bar standing in for one line of text, centred in a line box of that text's height. */
function Bar({ size = "sm", width, line, className }: { size?: BarSize; width: string; line?: string; className?: string }) {
  return (
    <div className={cn("flex min-w-0 items-center", line)}>
      <Skeleton className={cn(BAR[size], className)} style={{ width }} />
    </div>
  )
}

/** The screen reader's word for a skeleton. The skeleton itself is hidden from it. */
function Busy({ label }: { label: string }) {
  return <span className="sr-only">{label}</span>
}

/* ------------------------------------------------------------------------------------------------ ListSkeleton */

/** ListRow's padding per layout, and List's bleed for a column. Kept in step with list-row.tsx by a test. */
const ROW_PAD: Record<ListLayout, string> = { column: "pr-3 pl-0", flush: "pr-3 pl-0", connected: "px-(--work-text)", full: "pr-6 pl-3" }
const LIST_PAD: Record<ListLayout, string> = { column: "-mx-3", flush: "", connected: "", full: "" }

const px = (w: string) => (w.endsWith("px") ? Number.parseFloat(w) : Number.NaN)

/**
 * A placeholder for one cell, chosen by its column's width: up to 16 px a glyph (status, priority, icon), up to
 * 32 px a circle (an avatar), wider a text bar (a key, a time, a name).
 */
function Cell({ width, i, align = "start" }: { width: string; i: number; align?: "start" | "end" }) {
  const w = width === "var(--work-status)" ? workDensity.metrics.status : px(width)
  return (
    <span
      data-slot="skeleton-cell"
      className={cn("flex shrink-0 items-center", align === "end" ? "justify-end" : "justify-start")}
      style={{ width }}
    >
      {width === "var(--work-tile)" ? (
        <Skeleton className="size-(--work-tile) rounded-full" />
      ) : w <= 16 ? (
        <Skeleton className={w === workDensity.metrics.status ? "size-(--work-status)" : "size-3.5"} />
      ) : w <= 32 ? (
        <Skeleton className="rounded-full" style={{ width: Math.min(w, 24), height: Math.min(w, 24) }} />
      ) : (
        <Skeleton className={BAR.xs} style={{ width: `${55 + ((i * 15) % 45)}%` }} />
      )}
    </span>
  )
}

export type ListSkeletonProps = {
  density?: ListDensity
  /** How many rows. Enough to fill the first screen; the default is 8. */
  rows?: number
  /** The List's layout, so the rows line up with the real ones. */
  layout?: ListLayout
  /** The List's lead `columns`. Defaults to one 16 px glyph, or a 24 px avatar for two-line rows. */
  columns?: string[]
  /** The List's `trailingColumns`. */
  trailingColumns?: string[]
  /** One group header above the rows, as in a grouped list. */
  group?: boolean
  /** Keep the row menu's "⋯" slot at the end, as rows with a `menu` do, so the trailing cells do not shift. */
  menu?: boolean
  /** Rows offset into the width cycle, so two skeletons on a page do not look the same. */
  offset?: number
  className?: string
  style?: CSSProperties
}

/** Rows in ListRow's geometry: the 8 px gutter, the lead cells, the title (and secondary line), the trailing cells. */
function ListSkeleton({
  density = "default",
  rows = 8,
  layout = "column",
  columns,
  trailingColumns = [],
  group,
  menu,
  offset = 0,
  className,
  style,
}: ListSkeletonProps) {
  const twoLine = density === "two-line"
  const connected = layout === "connected"
  const lead = columns ?? [twoLine ? (connected ? "var(--work-tile)" : "24px") : "var(--work-status)"]
  return (
    <div
      data-slot="list-skeleton"
      data-surface={connected ? "frame" : undefined}
      data-density={density}
      data-layout={layout}
      role="status"
      className={cn("flex flex-col", LIST_PAD[layout], className)}
      style={style}
    >
      <Busy label="Loading the list" />
      {group && (
        <div
          data-slot="skeleton-group"
          aria-hidden
          className={cn("flex h-(--space-control) shrink-0 items-center gap-2", ROW_PAD[layout], layout === "full" && "bg-raised")}
        >
          <span className="mr-1 w-2 shrink-0" />
          <Skeleton className={cn(BAR.xs, "w-18")} />
        </div>
      )}
      {Array.from({ length: rows }, (_, n) => {
        const i = n + offset
        return (
          <div
            key={n}
            aria-hidden
            data-slot="skeleton-row"
            data-density={density}
            data-layout={layout}
            className={cn("flex shrink-0 items-center", rowHeight[density], ROW_PAD[layout])}
          >
            {!connected && <span className="mr-1 w-2 shrink-0 self-stretch" />}
            <div className={cn("flex min-w-0 flex-1 items-center self-stretch", connected && twoLine ? "gap-(--work-inset)" : "gap-(--work-lane-gap)")}>
              {lead.map((w, c) => (
                <Cell key={c} width={w} i={i + c} />
              ))}
              <div className={cn("flex min-w-0 flex-1 flex-col justify-center", twoLine && "gap-0.5")}>
                {/* Bars run against a 480 px line, not the whole row, so a wide list does not show slabs. */}
                <div className="w-full max-w-120">
                  <Bar width={barWidth(i)} line="h-4.5" />
                  {twoLine && <Bar size="xs" width={barWidth(i + 2)} line="h-4" />}
                </div>
              </div>
              {trailingColumns.length > 0 && (
                <span data-slot="skeleton-trailing" className="flex shrink-0 items-center gap-2">
                  {trailingColumns.map((w, c) => (
                    <Cell key={c} width={w} i={i + c + 1} align="end" />
                  ))}
                </span>
              )}
              {/* ListRow's "⋯": a 24 px ghost with -4 px at the end (44 px on a phone, mobile.css). */}
              {menu && <span data-slot="skeleton-menu" className="-mr-1 w-6 shrink-0" />}
            </div>
          </div>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------------------------------------------ PageSkeleton */

export type PageSkeletonKind = "list" | "record" | "doc" | "settings"

export type PageSkeletonProps = {
  kind: PageSkeletonKind
  /** For `list`: the page body's width (2.7). `full` runs the rows edge to edge. */
  width?: "list" | "full"
  /** For `list`: passed to ListSkeleton. */
  density?: ListDensity
  columns?: string[]
  trailingColumns?: string[]
  rows?: number
  className?: string
}

/** The page body's box (2.7): 24 px sides (16 on a phone), 24 top, 64 bottom, at a width. */
function Body({ width, kind, className, children }: { width: string; kind: PageSkeletonKind; className?: string; children: ReactNode }) {
  return (
    <div
      data-slot="page-skeleton"
      data-kind={kind}
      role="status"
      className={cn("mx-auto w-full px-6 pt-6 pb-16 max-md:px-4", width, className)}
    >
      <Busy label="Loading the page" />
      <div aria-hidden className="contents">
        {children}
      </div>
    </div>
  )
}

/** A paragraph of `lines` text bars, the last one short like the end of a real paragraph. */
function Paragraph({ lines, from, size = "sm", line }: { lines: number; from: number; size?: BarSize; line: string }) {
  return (
    <div className="flex flex-col">
      {Array.from({ length: lines }, (_, n) => (
        <Bar key={n} size={size} line={line} width={n === lines - 1 ? barWidth(from + n) : `${92 + ((from + n) % 3) * 4}%`} />
      ))}
    </div>
  )
}

/**
 * A record's page: a `read` body (720 with its padding, as PageBody makes it), then the 280 px properties column with a
 * hairline, stacked below 1024 as the page stacks.
 */
function RecordSkeleton({ className }: { className?: string }) {
  return (
    <div data-slot="page-skeleton" data-kind="record" role="status" className={cn("flex w-full max-lg:flex-col", className)}>
      <Busy label="Loading the page" />
      <div aria-hidden className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-180 px-6 pt-6 pb-16 max-md:px-4 max-lg:pb-6">
          <Bar size="xl" width="60%" line="h-7" />
          <div className="mt-4">
            <Paragraph lines={3} from={1} line="h-5" />
          </div>
          <div className="mt-10 flex flex-col gap-1">
            {[0, 1, 2].map((n) => (
              <div key={n} className="flex h-7 items-center gap-2">
                <Skeleton className="size-4 shrink-0 rounded-full" />
                <Skeleton className={BAR.sm} style={{ width: barWidth(n + 1) }} />
              </div>
            ))}
          </div>
        </div>
      </div>
      <div aria-hidden className="w-70 shrink-0 border-l border-border px-4 pt-6 max-lg:w-full max-lg:border-l-0 max-lg:border-t max-md:pt-4">
        {Array.from({ length: 6 }, (_, n) => (
          <div key={n} className="flex h-8 items-center gap-2">
            <span className="flex w-22 shrink-0 items-center">
              <Skeleton className={BAR.xs} style={{ width: 48 + (n % 3) * 8 }} />
            </span>
            <Skeleton className={BAR.sm} style={{ width: 64 + ((n * 23) % 48) }} />
          </div>
        ))}
      </div>
    </div>
  )
}

/** The doc page: a 28 px title, then paragraphs of 15/24 text in the 720 px column (7, Doc page). */
function DocSkeleton({ className }: { className?: string }) {
  return (
    <Body width="max-w-180" kind="doc" className={cn("pt-12", className)}>
      <Bar size="2xl" width="50%" line="h-9" />
      <div className="mt-8 flex flex-col gap-4">
        <Paragraph lines={4} from={0} size="md" line="h-6" />
        <Paragraph lines={3} from={2} size="md" line="h-6" />
        <Paragraph lines={5} from={1} size="md" line="h-6" />
      </div>
    </Body>
  )
}

/** Settings: the 176 px nav, a 32 px gap and the 640 px content of hairline groups with 56 px rows (7, Settings). */
function SettingsSkeleton({ className }: { className?: string }) {
  return (
    <Body width="max-w-224" kind="settings" className={className}>
      <div className="flex gap-8">
        <div className="flex w-44 shrink-0 flex-col max-md:hidden">
          {Array.from({ length: 6 }, (_, n) => (
            <div key={n} className="flex h-(--space-sm) items-center px-(--space-small)">
              <Skeleton className={BAR.sm} style={{ width: 56 + ((n * 17) % 40) }} />
            </div>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <Bar size="xl" width="120px" line="h-7" />
          <div className="mt-6 rounded-lg border border-border px-(--space-large)">
            {Array.from({ length: 4 }, (_, n) => (
              <div key={n} className="flex min-h-(--space-row) py-(--space-inset) items-center gap-4 border-border not-first:border-t">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <Bar width={`${24 + (n % 3) * 8}%`} line="h-4.5" />
                  <Bar size="xs" width={barWidth(n + 1)} line="h-4" />
                </div>
                {n % 2 === 0 ? (
                  <Skeleton className="h-4 w-7 shrink-0 rounded-full" />
                ) : (
                  <Skeleton className="h-(--space-control) w-40 shrink-0 rounded-md max-md:w-24" />
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </Body>
  )
}

/**
 * The body of a page while it loads, in that page's final layout. The real PageHeading is always rendered above it,
 * with the trail known from the route. It stands in for the whole PageBody, so it brings its own padding and width.
 */
function PageSkeleton({ kind, width = "list", density, columns, trailingColumns, rows, className }: PageSkeletonProps) {
  if (kind === "record") return <RecordSkeleton className={className} />
  if (kind === "doc") return <DocSkeleton className={className} />
  if (kind === "settings") return <SettingsSkeleton className={className} />
  if (width === "full") {
    return (
      <div data-slot="page-skeleton" data-kind="list" className={cn("w-full pt-2 pb-16", className)}>
        <ListSkeleton layout="full" density={density} columns={columns} trailingColumns={trailingColumns} rows={rows ?? 12} />
      </div>
    )
  }
  return (
    <div data-slot="page-skeleton" data-kind="list" className={cn("mx-auto w-full max-w-240 px-6 pt-6 pb-16 max-md:px-4", className)}>
      <ListSkeleton density={density} columns={columns} trailingColumns={trailingColumns} rows={rows ?? 10} />
    </div>
  )
}

export { Skeleton, ListSkeleton, PageSkeleton }
