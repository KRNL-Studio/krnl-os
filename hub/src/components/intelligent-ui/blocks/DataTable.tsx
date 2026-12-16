import { Fragment, useMemo } from 'react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { resolveTable, type TableColumn, type TableTotals } from '../resolve';
import type { DataTableBlock } from '../schema';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { RepairBindingCard } from './RepairBindingCard';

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

/** Rows of a database, with live column names, optional groups and totals. */
export function DataTable({ block }: { block: DataTableBlock }) {
  const env = useIntelligentUi();
  const r = useMemo(() => resolveTable(block, env.data, env.resolve), [block, env.data, env.resolve]);
  if (r.status === 'broken') return <RepairBindingCard broken={r.broken} title={block.title} onRepair={env.onRepairBinding} />;
  const { data } = r;
  const meta = data.shown < data.rowCount ? `${data.shown} of ${data.rowCount}` : `${data.rowCount} ${data.rowCount === 1 ? 'row' : 'rows'}`;
  return (
    <BlockFrame blockId={block.id} kind="data_table" title={data.title ?? data.databaseName} meta={meta} flush>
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
          <EmptyLine>No rows match.</EmptyLine>
        </div>
      ) : (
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
                  <TableRow key={`${g.key}:${row.id}`} data-row-id={row.id}>
                    {data.columns.map((c) => (
                      <TableCell key={c.propertyId} className={cn('max-w-64 truncate', c.numeric && 'text-right font-mono')}>
                        {row.cells[c.propertyId]}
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
      )}
    </BlockFrame>
  );
}
