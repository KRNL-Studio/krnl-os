import { useMemo, type ReactNode } from 'react';
import { useDay } from '../day';
import { Columns } from '../draw/Columns';
import { Land } from '../draw/Land';
import { useSeries } from '../draw/hooks';
import { Bar, Key, type Parts } from '../draw/parts';
import { Shares } from '../draw/Shares';
import { Trend } from '../draw/Trend';
import { Weeks } from '../draw/Weeks';
import { OTHER_GROUP, misses, monthLabel, resolveChart, type ChartData } from '../resolve';
import type { ChartBlock as ChartBlockSpec } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame, EmptyLine, Figure } from './BlockFrame';

/** Up to this many of a thing are drawn as a dot for each. */
const COUNTED = 40;
/** The most rows the table for a screen reader has. A longer drawing is read by moving through it. */
const READ_OUT = 62;

/** Names with a length across from each other. For kinds of things, which have no order of their own along a line. What is left over is many of them together, so it has no length to set beside one. */
function Bars({ data, parts }: { data: ChartData; parts?: Parts }) {
  const most = data.series.reduce((m, p) => (p.key === OTHER_GROUP ? m : Math.max(m, Math.abs(p.value))), data.scale.whole ?? 0) || 1;
  const bars = (
    <ul className="ui-bars" aria-hidden>
      {data.series.map((p, i) => (
        <li key={p.key} data-rest={p.key === OTHER_GROUP || undefined}>
          <p>
            <span>{p.label}</span>
            <b>{p.formatted}</b>
          </p>
          {p.key !== OTHER_GROUP && <Bar share={Math.abs(p.value) / most} falls={p.value < 0} tone={p.value < 0 ? 'quiet' : 'own'} parts={parts && { values: parts.values[i], colours: parts.colours }} />}
        </li>
      ))}
    </ul>
  );
  if (!parts) return bars;
  return (
    <>
      <Key parts={parts} />
      {bars}
    </>
  );
}

/** A colour for each part of a split chart. What is left over is grey. */
function useParts({ parts, series }: ChartData): Parts | undefined {
  const named = parts?.filter((p) => p.key !== OTHER_GROUP).length ?? 0;
  const colours = useSeries(Math.max(1, named));
  return useMemo(
    () =>
      parts && {
        names: parts.map((p) => p.label),
        colours: parts.map((p, i) => (p.key === OTHER_GROUP ? 'var(--grey)' : colours[i])),
        values: series.map((p) => p.parts?.map((part) => Math.max(0, part.value)) ?? []),
        says: (part, bar) => (bar === undefined ? parts[part].formatted : (series[bar]?.parts?.[part].formatted ?? '')),
      },
    [parts, series, colours],
  );
}

function Drawing({ data, label }: { data: ChartData; label: string }) {
  const { day, onPick } = useDay();
  const { series, time, target, chartType } = data;
  const values = useMemo(() => series.map((p) => p.value), [series]);
  const { low, high } = data.scale;
  const sizes = useMemo(
    // A total is measured from nothing. An average is shown between the lowest and the highest, or every day would look the same.
    () => series.map((p) => (p.none ? 0 : data.adds ? (p.value > 0 ? Math.max(0.05, p.value / (high || 1)) : 0) : 0.12 + 0.88 * (high === low ? 1 : (p.value - low) / (high - low)))),
    [series, data.adds, low, high],
  );
  const parts = useParts(data);
  const say = (i: number) => `${series[i]?.label}: ${series[i]?.formatted}`;
  const shared = { label, say };
  if (chartType === 'donut')
    return <Shares parts={series.map((p) => ({ key: p.key, name: p.label, value: p.value, says: p.formatted, rest: p.key === OTHER_GROUP }))} />;
  if (chartType === 'weeks')
    return (
      <Weeks
        {...shared}
        values={sizes}
        at={onPick && series.findIndex((p) => p.key === day)}
        onPick={onPick && ((i) => onPick(series[i].key))}
        first={((series[0]?.at ?? 0) + 3) % 7}
        months={series.flatMap((p, at) => (p.key.endsWith('-01') ? [{ at, label: monthLabel(p.key.slice(0, 7)).split(' ')[0] }] : []))}
      />
    );
  const goal = target && { value: target.value, label: target.label };
  if (chartType === 'trend') return <Trend {...shared} values={values} known={series.map((p) => !p.none)} target={goal} marks={data.marks} />;
  if (chartType === 'line')
    return (
      <Land {...shared} line values={values} height={190} low={data.scale.from} until={time?.until} before={time?.before} target={goal} marks={data.marks} centred={!data.upright && series.length > 1} />
    );
  if (!data.upright) return <Bars data={data} parts={parts} />;
  const each = data.counts && high <= COUNTED ? (high <= 12 ? 1 : 3) : undefined;
  return (
    <Columns
      {...shared}
      values={values}
      names={series.map((p) => p.short)}
      each={each}
      height={each ? Math.min(170, Math.max(Math.ceil(high / each) * 26 + 6, goal ? 120 : 0)) : 170}
      target={goal}
      parts={parts}
      quiet={target && series.map((p) => misses(target, p.value))}
      at={time && time.until < 1 ? Math.round(time.until * (series.length - 1)) : undefined}
    />
  );
}

/** One value over time or by group, as a hill, columns, dots or shares. A screen reader gets the same as a table. */
export function ChartBlock({ block }: { block: ChartBlockSpec }) {
  return (
    <BlockData block={block} resolve={resolveChart}>
      {(data, repairs) => <Chart block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

function Chart({ block, data, repairs }: { block: ChartBlockSpec; data: ChartData; repairs: ReactNode }) {
  const title = data.title ?? `${data.valueName} by ${data.groupName.toLowerCase()}`;
  const empty = data.series.every((p) => p.none || p.value === 0);
  const tells = !!(data.unit || data.note);
  return (
    <BlockFrame blockId={block.id} kind="chart_block" title={title} aside={!tells && !empty && data.totalWord && `${data.totalWord} ${data.formattedTotal}`}>
      {repairs}
      {empty ? (
        <EmptyLine>Nothing to chart yet.</EmptyLine>
      ) : (
        <>
          {tells && <Figure value={data.formattedTotal} unit={data.unit} note={data.note} />}
          <Drawing data={data} label={title} />
          {data.key && <p className="ui-note">{data.key}</p>}
        </>
      )}
      {data.series.length <= READ_OUT && (
        <table className="sr-only">
          <caption>{title}</caption>
          <thead>
            <tr>
              <th scope="col">{data.groupName}</th>
              <th scope="col">{data.valueName}</th>
              {data.parts?.map((part) => (
                <th key={part.key} scope="col">
                  {part.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.series.map((p) => (
              <tr key={p.key}>
                <td>{p.label}</td>
                <td>{p.formatted}</td>
                {p.parts?.map((part, i) => <td key={i}>{part.formatted}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </BlockFrame>
  );
}
