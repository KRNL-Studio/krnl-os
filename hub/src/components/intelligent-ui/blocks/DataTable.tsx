import { Fragment, type ReactNode } from 'react';
import { cn } from '@/lib/utils';
import { useIntelligentUi } from '../context';
import { useWidth } from '../draw/hooks';
import { resolveTable, type TableColumn, type TableData, type TableRowData, type TableTotals } from '../resolve';
import type { DataTableBlock } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { NoRows, RowName, Source, Tags } from './RowParts';

function TotalsRow({ columns, totals, label }: { columns: TableColumn[]; totals: TableTotals; label: string }) {
  // The label sits in the first column that has no total. When every column is a number, it goes
  // in front of the first total, so the row still says what it is.
  const labelAt = columns.findIndex((c) => !c.numeric);
  const name = <span className="font-medium text-muted-foreground">{label}</span>;
  return (
    <tr data-totals>
      {columns.map((c, i) => (
        <td key={c.propertyId} data-numeric={c.numeric || undefined}>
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
        </td>
      ))}
    </tr>
  );
}

const cellOf = (row: TableRowData, propertyId: string) => {
  const tags = row.tags[propertyId];
  return tags?.length ? <Tags tags={tags} /> : row.cells[propertyId];
};

function Columns({ data, databaseId }: { data: TableData; databaseId: string }) {
  const { onOpenRow } = useIntelligentUi();
  return (
    <div className="ui-table">
      <table>
        <thead>
          <tr>
            {data.columns.map((c) => (
              <th key={c.propertyId} scope="col" data-property-id={c.propertyId} data-numeric={c.numeric || undefined}>
                {c.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.groups.map((g) => (
            <Fragment key={g.key}>
              {data.grouped && (
                <tr data-group>
                  <td colSpan={data.columns.length}>
                    {g.label} {g.rows.length}
                  </td>
                </tr>
              )}
              {g.rows.map((row) => (
                <tr key={`${g.key}:${row.id}`} data-row-id={row.id} className={cn(onOpenRow && 'cursor-pointer')} onClick={onOpenRow && (() => onOpenRow(databaseId, row.id))}>
                  {data.columns.map((c) => (
                    <td key={c.propertyId} data-numeric={c.numeric || undefined}>
                      {c.propertyId === data.titleId ? (
                        <RowName databaseId={databaseId} rowId={row.id}>
                          {row.cells[c.propertyId] || 'Untitled'}
                        </RowName>
                      ) : (
                        cellOf(row, c.propertyId)
                      )}
                    </td>
                  ))}
                </tr>
              ))}
              {data.grouped && g.totals && <TotalsRow columns={data.columns} totals={g.totals} label="Subtotal" />}
            </Fragment>
          ))}
          {data.totals && <TotalsRow columns={data.columns} totals={data.totals} label="Total" />}
        </tbody>
      </table>
    </div>
  );
}

function LineTotals({ columns, totals, label }: { columns: TableColumn[]; totals: TableTotals; label: string }) {
  return (
    <p data-totals className="ui-lines-total">
      <b>{label}</b>
      {columns
        .filter((c) => c.numeric)
        .map((c) => (
          <span key={c.propertyId}>
            {c.name} <b>{totals[c.propertyId]}</b>
          </span>
        ))}
    </p>
  );
}

/** The same rows where there is little room: a row's name, then its other cells on the lines under it, so none is off the screen. */
function Lines({ data, databaseId }: { data: TableData; databaseId: string }) {
  const rest = data.columns.filter((c) => c.propertyId !== data.titleId);
  return data.groups.map((g, i) => (
    <Fragment key={g.key}>
      {data.grouped && <h4>{`${g.label} ${g.rows.length}`}</h4>}
      <ul className="ui-lines">
        {g.rows.map((row) => (
          <li key={row.id} data-row-id={row.id}>
            {data.titleId && (
              <RowName covers databaseId={databaseId} rowId={row.id}>
                {row.cells[data.titleId] || 'Untitled'}
              </RowName>
            )}
            <dl>
              {rest
                .filter((c) => row.cells[c.propertyId])
                .map((c) => (
                  <div key={c.propertyId}>
                    <dt className={row.tags[c.propertyId] && 'sr-only'}>{c.name}</dt>
                    <dd>{cellOf(row, c.propertyId)}</dd>
                  </div>
                ))}
            </dl>
          </li>
        ))}
      </ul>
      {data.grouped && g.totals && <LineTotals columns={data.columns} totals={g.totals} label="Subtotal" />}
      {data.totals && i === data.groups.length - 1 && <LineTotals columns={data.columns} totals={data.totals} label="Total" />}
    </Fragment>
  ));
}

/** Rows of a database, with live column names, optional groups and totals. */
export function DataTable({ block }: { block: DataTableBlock }) {
  return (
    <BlockData block={block} resolve={resolveTable}>
      {(data, repairs) => <Rowed block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

/** Room a column needs to be read in. With less, the rows are lines. */
const COLUMN = 104;

function Rowed({ block, data, repairs }: { block: DataTableBlock; data: TableData; repairs: ReactNode }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const count = data.shown < data.rowCount ? `${data.shown} of ${data.rowCount}` : `${data.rowCount} ${data.rowCount === 1 ? 'row' : 'rows'}`;
  const Rows = width > 0 && width < Math.min(560, data.columns.length * COLUMN) ? Lines : Columns;
  return (
    <BlockFrame
      blockId={block.id}
      kind="data_table"
      title={data.title ?? data.databaseName}
      aside={
        <Source block={block} name={data.databaseName}>
          <span>{count}</span>
        </Source>
      }
    >
      {repairs}
      <div ref={ref}>
        {data.columns.length === 0 ? (
          <EmptyLine>No columns to show.</EmptyLine>
        ) : data.rowCount === 0 ? (
          <NoRows block={block}>{data.allRows ? 'No rows match.' : 'No rows yet.'}</NoRows>
        ) : (
          <Rows data={data} databaseId={block.databaseId} />
        )}
      </div>
    </BlockFrame>
  );
}
