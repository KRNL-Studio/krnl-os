import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type KeyboardCoordinateGetter,
} from '@dnd-kit/core';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { errorText } from '@/lib/errors';
import { useIntelligentUi } from '../context';
import { useWidth } from '../draw/hooks';
import { Land } from '../draw/Land';
import { Look } from '../Look';
import { resolveBoard, type BoardCard, type BoardColumn, type BoardData } from '../resolve';
import type { BoardViewBlock } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame, EmptyLine } from './BlockFrame';
import { Face, FirstRow, RowName, Source, Tags } from './RowParts';

/** Under this width one lane is shown at a time, and its name picks it. */
const NARROW = 620;
const LANE = 168;
/** Cards a lane shows before it is asked for more. */
const FIRST = 12;

/** Cards in lanes by a select or status property, under a hill of what each lane is worth. A card opens its row, and moves to another lane. */
export function BoardView({ block }: { block: BoardViewBlock }) {
  return (
    <BlockData block={block} resolve={resolveBoard}>
      {(data, repairs) => <Board block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

/** Where cards have been put and the core has not said so yet. */
type Moved = Record<string, { to: string; written: boolean }>;
const laneOf = (data: BoardData, id: string) => data.columns.find((c) => c.cards.some((card) => card.id === id))?.key;

/** The lanes with the cards where the viewer has put them. */
export function placed(columns: BoardColumn[], moved: Moved): BoardColumn[] {
  const away = columns.flatMap((c) => c.cards.filter((card) => moved[card.id] && moved[card.id].to !== c.key));
  if (!away.length) return columns;
  return columns.map((c) => {
    const left = c.cards.filter((card) => !away.includes(card));
    const came = away.filter((card) => moved[card.id].to === c.key);
    return { ...c, cards: [...came, ...left], count: c.count + left.length + came.length - c.cards.length };
  });
}

/** The arrow keys carry a card from lane to lane. */
const byLane: KeyboardCoordinateGetter = (event, { currentCoordinates, context }) => {
  const way = { ArrowLeft: -1, ArrowRight: 1 }[event.code];
  if (!way) return;
  event.preventDefault();
  const lanes = [...context.droppableRects.values()].sort((a, b) => a.left - b.left);
  const from = context.collisionRect ? context.collisionRect.left + context.collisionRect.width / 2 : currentCoordinates.x;
  const at = lanes.findIndex((lane) => from >= lane.left && from <= lane.right);
  const next = lanes[Math.min(lanes.length - 1, Math.max(0, at + way))];
  return next && { x: next.left + 8, y: next.top + 40 };
};
const underHand: CollisionDetection = (args) => {
  const hits = pointerWithin(args);
  return hits.length ? hits : rectIntersection(args);
};

function Board({ block, data, repairs }: { block: BoardViewBlock; data: BoardData; repairs: ReactNode }) {
  const { onExecuteAction } = useIntelligentUi();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [moved, setMoved] = useState<Moved>({});
  const [seen, setSeen] = useState(data);
  // What the core now says is so is no longer held here.
  if (seen !== data) {
    setSeen(data);
    setMoved((all) => Object.fromEntries(Object.entries(all).filter(([id, m]) => !m.written && laneOf(data, id) !== m.to)));
  }
  const columns = useMemo(() => placed(data.columns, moved), [data.columns, moved]);
  const [held, setHeld] = useState<BoardCard | null>(null);
  const [lane, setLane] = useState<string | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: byLane }));
  const moves = data.moves && !!onExecuteAction;
  const move = async (id: string, to: string) => {
    if (laneOf({ ...data, columns }, id) === to) return;
    setMoved((all) => ({ ...all, [id]: { to, written: false } }));
    try {
      await onExecuteAction!(
        { type: 'db_row_update', databaseId: block.databaseId, rowId: id, values: { [block.groupByPropertyId]: to === '__empty' ? null : to } },
        { source: 'block', blockId: block.id },
      );
      setMoved((all) => (all[id] ? { ...all, [id]: { to, written: true } } : all));
    } catch (e) {
      setMoved(({ [id]: _, ...rest }) => rest);
      toast.error(errorText(e));
    }
  };
  const one = width > 0 && width < NARROW;
  // On a phone the first lane with something in it is open.
  const open = columns.some((c) => c.key === lane) ? lane : (columns.find((c) => c.cards.length) ?? columns[0])?.key;
  const worth = columns.map((c) => c.total ?? c.count);
  // A new card begins in the first lane, or in the one that is open on a phone.
  const lead = one ? open : columns.find((c) => c.key !== '__empty')?.key;
  const starts = moves && lead && lead !== '__empty' ? { [block.groupByPropertyId]: lead } : undefined;
  const many = !one && width > 0 && columns.length * LANE > width;
  return (
    <BlockFrame blockId={block.id} kind="board_view" title={data.title ?? data.databaseName} aside={<Source block={block} name={data.databaseName} values={starts} />}>
      {repairs}
      {data.columns.length === 0 ? (
        <EmptyLine>No rows match.</EmptyLine>
      ) : (
        <DndContext
          sensors={sensors}
          collisionDetection={underHand}
          onDragStart={(e) => setHeld(columns.flatMap((c) => c.cards).find((card) => card.id === e.active.id) ?? null)}
          onDragCancel={() => setHeld(null)}
          onDragEnd={(e) => {
            setHeld(null);
            if (e.over) void move(String(e.active.id), String(e.over.id));
          }}
        >
          <div ref={ref} className={many ? 'overflow-x-auto overscroll-x-contain' : undefined}>
            <div style={many ? { width: columns.length * LANE } : undefined}>
              {columns.length > 2 && worth.some((v) => v > 0) && (
                <Land
                  label={data.valueName ? `${data.valueName} in each` : 'How many in each'}
                  values={worth.map((v) => Math.max(0, v))}
                  centred
                  height={one ? 96 : 128}
                  cell={one ? 5 : 7}
                  say={(i) => `${columns[i].label}: ${columns[i].formattedTotal ?? columns[i].count}`}
                />
              )}
              <div className="ui-lanes" data-one={one || undefined}>
                {columns.map((column) => (
                  <Lane key={column.key} column={column} on={!one || column.key === open} onPick={one ? () => setLane(column.key) : undefined}>
                    {(card) => <Card key={card.id} databaseId={block.databaseId} card={card} moves={moves} />}
                  </Lane>
                ))}
              </div>
            </div>
          </div>
          <FirstRow block={block} values={starts} />
          {/* Carried over the whole page, so no box on the way can cut it. */}
          {held &&
            createPortal(
              <Look>
                <DragOverlay dropAnimation={null}>
                  <div className="ui-card" data-held>
                    <CardWords card={held} />
                  </div>
                </DragOverlay>
              </Look>,
              document.body,
            )}
        </DndContext>
      )}
    </BlockFrame>
  );
}

function Lane({ column, on, onPick, children }: { column: BoardColumn; on: boolean; onPick?: () => void; children: (card: BoardCard) => ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: column.key });
  const [all, setAll] = useState(false);
  const shown = all ? column.cards : column.cards.slice(0, FIRST);
  const more = column.count - shown.length;
  const { label, count, formattedTotal } = column;
  return (
    <section ref={setNodeRef} className="ui-lane" data-over={isOver || undefined} data-on={on || undefined} aria-label={column.label}>
      {onPick ? (
        <Button variant="ghost" className="ui-lane-head" aria-pressed={on} onClick={onPick}>
          <span>{label}</span>
          <b>{count}</b>
        </Button>
      ) : (
        <div className="ui-lane-head">
          <span>
            {label}
            {formattedTotal !== undefined && <small aria-label={`${count} in all`}>{count}</small>}
          </span>
          <b style={{ '--letters': Math.max(4, (formattedTotal ?? '').length) } as CSSProperties}>{formattedTotal ?? count}</b>
        </div>
      )}
      <div className="ui-lane-cards">
        {onPick && formattedTotal !== undefined && <b className="ui-lane-worth">{formattedTotal}</b>}
        {shown.map(children)}
        {more > 0 && (all ? <EmptyLine>{`And ${more} more in the table.`}</EmptyLine> : column.cards.length > shown.length && (
          <Button size="sm" variant="ghost" className="mt-1 -ml-2" onClick={() => setAll(true)}>
            {`Show ${column.cards.length - shown.length} more`}
          </Button>
        ))}
      </div>
    </section>
  );
}

function Card({ databaseId, card, moves }: { databaseId: string; card: BoardCard; moves: boolean }) {
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, isDragging } = useDraggable({ id: card.id, disabled: !moves, attributes: { role: 'group', roleDescription: 'card that can be moved' } });
  return (
    <article
      ref={(el) => {
        setNodeRef(el);
        setActivatorNodeRef(el);
      }}
      data-row-id={card.id}
      data-moves={moves || undefined}
      data-away={isDragging || undefined}
      className="ui-card"
      {...(moves && { ...attributes, ...listeners })}
    >
      <CardWords card={card} databaseId={databaseId} />
    </article>
  );
}

/** What a card says: its name, words under it, then a number, dates, options and a face on one line. */
function CardWords({ card, databaseId }: { card: BoardCard; databaseId?: string }) {
  const of = (...kinds: string[]) => card.fields.filter((f) => kinds.includes(f.kind));
  const [words, numbers, rest, people] = [of('words', 'tick'), of('number'), of('date', 'option'), of('person')];
  return (
    <>
      {databaseId ? (
        <RowName covers databaseId={databaseId} rowId={card.id}>
          {card.title}
        </RowName>
      ) : (
        <span className="ui-name">{card.title}</span>
      )}
      {words.map((f) => (
        <span key={f.propertyId}>{f.kind === 'tick' ? `${f.name}: ${f.text.toLowerCase()}` : f.text}</span>
      ))}
      {numbers.length + rest.length + people.length > 0 && (
        <p>
          {numbers.map((f) => (
            <b key={f.propertyId}>{f.text}</b>
          ))}
          {rest.map((f) => (f.tags?.length ? <Tags key={f.propertyId} tags={f.tags} /> : <small key={f.propertyId}>{f.text}</small>))}
          {people.map((f) => (
            <Face key={f.propertyId} name={f.text} />
          ))}
        </p>
      )}
    </>
  );
}
