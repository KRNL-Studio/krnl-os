import { type ReactNode } from 'react';
import { optionSwatch } from '@/databases/presentation';
import { useIntelligentUi } from '../context';
import { Meter } from '../draw/parts';
import { Poster } from '../draw/Poster';
import { resolveGallery, type GalleryData } from '../resolve';
import type { GalleryViewBlock } from '../schema';
import { BlockData } from './BlockData';
import { BlockFrame } from './BlockFrame';
import { NoRows, RowName, Source } from './RowParts';

const STARS = 5;
/** Rows as printed cards, each with a drawing and a colour of its own. For things people know by sight: films, books, places. */
export function GalleryView({ block }: { block: GalleryViewBlock }) {
  return (
    <BlockData block={block} resolve={resolveGallery}>
      {(data, repairs) => <Gallery block={block} data={data} repairs={repairs} />}
    </BlockData>
  );
}

function Gallery({ block, data, repairs }: { block: GalleryViewBlock; data: GalleryData; repairs: ReactNode }) {
  const { onOpenRow } = useIntelligentUi();
  return (
    <BlockFrame
      blockId={block.id}
      kind="gallery_view"
      title={data.title ?? data.databaseName}
      aside={
        <Source block={block} name={data.databaseName}>
          <span>{data.count > data.cards.length ? `${data.cards.length} of ${data.count}` : data.count}</span>
        </Source>
      }
    >
      {repairs}
      {data.count === 0 ? (
        <NoRows block={block}>{data.empty}</NoRows>
      ) : (
        <ul className="ui-gallery">
          {data.cards.map((card) => (
            <li key={card.id} data-row-id={card.id} data-opens={!!onOpenRow || undefined} className="ui-tile">
              <Poster title={card.title} captions={card.captions} drawing={card.drawing} colour={card.colour && (card.colour.startsWith('#') ? card.colour : optionSwatch(card.colour).hex)} />
              <RowName covers databaseId={block.databaseId} rowId={card.id}>
                {card.title}
              </RowName>
              {data.rated && <Meter tone="ink" label={card.rating == null ? 'No rating yet' : `${card.rating} of ${STARS}`} value={card.rating ?? 0} of={STARS} />}
            </li>
          ))}
        </ul>
      )}
    </BlockFrame>
  );
}
