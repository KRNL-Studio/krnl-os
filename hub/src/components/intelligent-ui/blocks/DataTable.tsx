import { Fragment, useMemo } from 'react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveTable, type TableColumn, type TableData, type TableRowData, type TableTotals } from '../resolve';
import type { DataTableBlock } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';
import { DatabaseMeta, RowName, Tags } from './RowParts';

function TotalsRow({ columns, totals, label }: { columns: TableColumn[]; totals: TableTotals; label: string }) {
  // The label sits in the first column that has no total. When every column is a number, it goes
  // in front of the first total, so the row still says what it is.
  const labelAt = columns.findIndex((c) => !c.numeric);
  const name = <span className="font-medium text-muted-foreground">{label}</span>;
  return (
    <TableRow data-totals className="bg-raised hover:bg-raised">
      {columns.map((c, i) => (
        <TableCell key={c.propertyId} className={cn('text-xs', c.numeric && 'text-right font-mono')}>
          {c.numeric ? (
            labelAt === -1 && i === 0 ? (
              <>
                {name} {totals[c.propertyId]}
              </>
            ) : (
              totals[c.propertyId]
            )
          ) : i === labelAt ? (
            name
          ) : null}
        </TableCell>
      ))}
    </TableRow>
  );
}

const cellOf = (row: TableRowData, propertyId: string) => {
  const tags = row.tags[propertyId];
  return tags?.length ? <Tags onCard tags={tags} /> : row.cells[propertyId];
};

function Columns({ data, databaseId }: { data: TableData; databaseId: string }) {
  const { onOpenRow } = useIntelligentUi();
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {data.columns.map((c) => (
            <TableHead key={c.propertyId} data-property-id={c.propertyId} className={cn(c.numeric && 'text-right')}>
              {c.name}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {data.groups.map((g) => (
          <Fragment key={g.key}>
            {data.grouped && (
              <TableRow className="bg-fill-hover hover:bg-fill-hover">
                <TableCell colSpan={data.columns.length} className="text-xs font-medium text-muted-foreground">
                  {g.label} <span className="font-mono">{g.rows.length}</span>
                </TableCell>
              </TableRow>
            )}
            {g.rows.map((row) => (
              <TableRow
                key={`${g.key}:${row.id}`}
                data-row-id={row.id}
                className={cn(onOpenRow && 'cursor-pointer')}
                onClick={onOpenRow && (() => onOpenRow(databaseId, row.id))}
              >
                {data.columns.map((c) => (
                  <TableCell key={c.propertyId} className={cn('max-w-64 truncate', c.numeric && 'text-right font-mono')}>
                    {c.propertyId === data.titleId ? (
                      <RowName databaseId={databaseId} rowId={row.id} className="align-middle text-sm font-medium">
                        {row.cells[c.propertyId] || 'Untitled'}
                      </RowName>
                    ) : (
                      cellOf(row, c.propertyId)
                    )}
                  </TableCell>
                ))}
              </TableRow>
            ))}
            {data.grouped && g.totals && <TotalsRow columns={data.columns} totals={g.totals} label="Subtotal" />}
          </Fragment>
        ))}
        {data.totals && <TotalsRow columns={data.columns} totals={data.totals} label="Total" />}
      </TableBody>
    </Table>
  );
}

function PhoneTotals({ columns, totals, label }: { columns: TableColumn[]; totals: TableTotals; label: string }) {
  return (
    <p data-totals className="flex flex-wrap gap-x-3 bg-raised px-4 py-2 text-xs text-muted-foreground">
      <span className="font-medium">{label}</span>
      {columns
        .filter((c) => c.numeric)
        .map((c) => (
          <span key={c.propertyId}>
            {c.name} <span className="font-mono text-foreground">{totals[c.propertyId]}</span>
          </span>
        ))}
    </p>
  );
}

/** The same rows on a phone: a row's name, then its other cells on the lines under it, so none is off the screen. */
function Lines({ data, databaseId }: { data: TableData; databaseId: string }) {
  const rest = data.columns.filter((c) => c.propertyId !== data.titleId);
  return (
    <div>
      {data.groups.map((g) => (
        <Fragment key={g.key}>
          {data.grouped && (
            <p className="bg-fill-hover px-4 py-1.5 text-xs font-medium text-muted-foreground">
              {g.label} <span className="font-mono">{g.rows.length}</span>
            </p>
          )}
          <ul className="py-1">
            {g.rows.map((row) => (
              <li key={row.id} data-row-id={row.id} className="relative flex flex-col gap-1 px-4 py-2 active:bg-fill-pressed">
                {data.titleId && (
                  <RowName covers databaseId={databaseId} rowId={row.id} className="text-sm font-medium">
                    {row.cells[data.titleId] || 'Untitled'}
                  </RowName>
                )}
                <dl className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  {rest
                    .filter((c) => row.cells[c.propertyId])
                    .map((c) => (
                      <div key={c.propertyId} className="flex max-w-full min-w-0 items-center gap-1.5">
                        <dt className={row.tags[c.propertyId] ? 'sr-only' : 'shrink-0 text-muted-foreground'}>{c.name}</dt>
                        <dd className="min-w-0 truncate">{cellOf(row, c.propertyId)}</dd>
                      </div>
                    ))}
                </dl>
              </li>
            ))}
          </ul>
          {data.grouped && g.totals && <PhoneTotals columns={data.columns} totals={g.totals} label="Subtotal" />}
        </Fragment>
      ))}
      {data.totals && <PhoneTotals columns={data.columns} totals={data.totals} label="Total" />}
    </div>
  );
}

/** Rows of a database, with live column names, optional groups and totals. */
export function DataTable({ block }: { block: DataTableBlock }) {
  const env = useIntelligentUi();
  const phone = useIsMobile();
  const r = useMemo(() => resolveTable(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  const meta = data.shown < data.rowCount ? `${data.shown} of ${data.rowCount}` : `${data.rowCount} ${data.rowCount === 1 ? 'row' : 'rows'}`;
  const Rows = phone ? Lines : Columns;
  return (
    <BlockFrame
      blockId={block.id}
      kind="data_table"
      title={data.title ?? data.databaseName}
      meta={
        <DatabaseMeta databaseId={block.databaseId} name={data.databaseName}>
          {meta}
        </DatabaseMeta>
      }
      flush
    >
      {r.warnings.length > 0 && (
        <div className="px-4">
          <RepairBindingCard inline broken={r.warnings} onRepair={env.onRepairBinding} />
        </div>
      )}
      {/* A flush card ends 4 px under its body, so a line in place of the table keeps 12 more: 16 below, as above. */}
      {data.columns.length === 0 ? (
        <div className="px-4 pb-3">
          <EmptyLine>No columns to show.</EmptyLine>
        </div>
      ) : data.rowCount === 0 ? (
        <div className="px-4 pb-3">
          <EmptyLine>{data.allRows ? 'No rows match.' : 'No rows yet.'}</EmptyLine>
        </div>
      ) : (
        <Rows data={data} databaseId={block.databaseId} />
      )}
    </BlockFrame>
  );
}
