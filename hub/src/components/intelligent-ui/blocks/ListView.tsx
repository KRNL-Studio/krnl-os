import { type ReactNode } from 'react';
import { resolveList, type ListData } from '../resolve';
import type { ListViewBlock } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame } from './BlockFrame';
import { End, NoRows, Press, RowName, Source } from './RowParts';

/** Rows on lines: words under the name, and numbers, dates, options and faces across from it. */
export function ListView({ block }: { block: ListViewBlock }) {
  return (
    <BlockData block={block} resolve={resolveList}>
      {(data, repairs) => <List block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

function List({ block, data, repairs }: { block: ListViewBlock; data: ListData; repairs: ReactNode }) {
  return (
    <BlockFrame
      blockId={block.id}
      kind="list_view"
      title={data.title ?? data.databaseName}
      aside={
        <Source block={block} name={data.databaseName}>
          {data.count > data.rows.length && <span>{`${data.rows.length} of ${data.count}`}</span>}
        </Source>
      }
    >
      {repairs}
      {data.count === 0 ? (
        <NoRows block={block}>{data.empty}</NoRows>
      ) : (
        <ul className="ui-rows">
          {data.rows.map((row) => (
            <li key={row.id} data-row-id={row.id} data-long={row.ends.length + Number(!!row.press) > 1 || undefined}>
              <div className="ui-who">
                <RowName covers databaseId={block.databaseId} rowId={row.id}>
                  {row.title}
                </RowName>
                {row.under && <small>{row.under}</small>}
              </div>
              {row.ends.length > 0 && (
                <div className="ui-ends">
                  {row.ends.map((field) => (
                    <End key={field.propertyId} field={field} />
                  ))}
                </div>
              )}
              {row.press && <Press blockId={block.id} databaseId={block.databaseId} rowId={row.id} title={row.title} press={row.press} />}
            </li>
          ))}
        </ul>
      )}
    </BlockFrame>
  );
}
