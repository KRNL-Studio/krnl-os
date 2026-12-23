import { useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useMutation } from 'convex/react';
import { toast } from 'sonner';
import { api } from '../../../shared/api';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { Hint } from '@/components/Hint';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { SegmentedControl, type SegmentedItem } from '@/components/ui/segmented';
import { confirmAction } from '@/lib/confirm';
import { errorText } from '@/lib/errors';
import { afterPaint } from '@/lib/idle';
import { saveDownload, saveProblem, toastSaved } from '@/lib/saveDownload';
import { useTheme } from '@/lib/theme';
import { shipped } from '@/theme/builtins';
import { readTheme, type Theme } from '@/theme/contract';
import type { Parts } from '@/theme/made/make';
import { newId, takeApart } from '@/theme/made/make';
import { fileName, fromElsewhere, fromFile, shareable, toFile } from '@/theme/made/share';
import { MADE } from '@/theme/made/shipped';
import { withLook } from '@/theme/look';
import { chosenTheme, tryOn } from '@/theme/made/wear';
import { useLook } from '@/theme/useLook';
import { THEME_PICTURES, ThemePicture } from '@/world/ArtPicture';
import { pictureFile } from '@/world/pictures';
import { here, useKeep } from '../make/pictures';
import { readDraft, saveDraft } from '../make/useMaker';
import { useWorkspace } from '../workspace';

export type Making = { begin: Parts; themes: Theme[]; exists: boolean };

const pictured = (theme: Theme): SegmentedItem<string> => ({ value: theme.id, label: theme.name, preview: <ThemePicture theme={theme} /> });
const [SYSTEM] = THEME_PICTURES.filter(({ value }) => value === 'system');
const OURS = [...THEME_PICTURES.filter((item) => item !== SYSTEM), ...MADE.map(pictured), SYSTEM];
/** A theme with everything in it, as a choice of its own. */
const asChoice = (theme: Theme) => ({ themeId: theme.id, mode: 'mixed' as const, density: theme.values.space.density, custom: theme });
const NONE: Theme[] = [];

/** Every theme there is to wear, and what can be done with one of your own. */
export function Themes({ onMake }: { onMake: (making: Making) => void }) {
  const { choice, theme: worn, setTheme, wear, account } = useTheme();
  const look = useLook();
  const { workspace, me } = useWorkspace();
  const workspaceId = workspace._id;
  const library = useOptionalQuery(api.appearance.library, {});
  const offers = useOptionalQuery(api.appearance.offers, { workspaceId });
  const offer = useMutation(api.appearance.offer);
  const withdraw = useMutation(api.appearance.withdraw);
  const remove = useMutation(api.appearance.remove);

  const saved = library.status === 'ok' ? library.value : undefined;
  const offered = offers.status === 'ok' ? offers.value : undefined;
  const yours = useMemo(() => (saved ?? NONE).flatMap((theme) => readTheme(theme) ?? []), [saved]);
  // What someone else made is looked over here too, and not only in the core.
  const others = useMemo(() => (offered ?? []).flatMap(({ theme, by }) => (by !== me._id && fromElsewhere(theme)) || []), [offered, me._id]);
  const known = [...MADE, ...yours, ...others];
  // A theme worn from elsewhere, such as the workspace's own, stays on offer after another is tried over it.
  const [first] = useState(choice);
  const extra = first.custom && saved && !known.some((t) => t.id === first.themeId) ? first.custom : undefined;
  // The same pictures as long as the themes are the same, so putting one on draws none of them again.
  const yoursPictured = useMemo(() => [...yours, ...(extra ? [extra] : [])].map(pictured), [yours, extra]);
  const othersPictured = useMemo(() => others.map(pictured), [others]);
  const themes = [...known, ...(extra ? [extra] : [])];

  const put = (id: string) => {
    if (id === first.themeId && first.custom) return wear(first);
    const theme = themes.find((t) => t.id === id);
    if (theme) wear(asChoice(theme));
    else setTheme(id);
  };
  // A theme lays the whole page out again. The press shows first, and of several quick ones only the last is put on.
  const [pressed, setPressed] = useState<string>();
  const last = useRef<string>(undefined);
  const pick = (id: string) => {
    last.current = id;
    setPressed(id);
    afterPaint(() => {
      if (last.current !== id) return;
      put(id);
      setPressed(undefined);
    });
  };
  const shown = pressed ?? worn;
  const mine = yours.find((t) => t.id === worn);
  const [draft, setDraft] = useState(readDraft);
  const make = (begin: Parts) => onMake({ begin, themes: [...shipped.themes, ...themes], exists: yours.some((t) => t.id === begin.id) });
  const run = (act: Promise<unknown>, said: string, then?: () => void) =>
    void act.then(
      () => {
        then?.();
        toast.success(said);
      },
      (e) => toast.error(errorText(e)),
    );

  return (
    <>
      <SegmentedControl aria-label="Theme" className="pictures themes" value={shown} onValueChange={pick} items={OURS} />
      {(yours.length > 0 || extra) && (
        <section>
          <h3 aria-hidden>Yours</h3>
          <SegmentedControl aria-label="Yours" className="pictures themes" value={shown} onValueChange={pick} items={yoursPictured} />
        </section>
      )}
      {mine && (
        <div className="tune-acts">
          <Button variant="secondary" onClick={() => make(takeApart(chosenTheme(look), mine.id, mine.name))}>
            Change {mine.name}
          </Button>
          <More
            name={mine.name}
            guest={me.role === 'guest'}
            offered={!!offered?.some(({ theme }) => theme.id === mine.id)}
            onOffer={() => run(offer({ workspaceId, value: shareable(mine) }), `Everyone in ${workspace.name} can wear ${mine.name}`)}
            onStop={() => run(withdraw({ workspaceId, themeId: mine.id }), `${mine.name} is only yours again`)}
            onFile={() => void toFileOf(mine)}
            onDelete={() => {
              void confirmAction({
                title: `Delete ${mine.name}?`,
                description: 'It goes from your account. People who wear it keep it.',
                confirmLabel: 'Delete',
                destructive: true,
              }).then((yes) => {
                if (!yes) return;
                run(remove({ themeId: mine.id }), `${mine.name} is deleted`, () => {
                  if (account?.save && account.workspace) account.save(null);
                  else setTheme(shipped.defaultChoice);
                });
              });
            }}
          />
        </div>
      )}
      {others.length > 0 && (
        <section>
          <h3 aria-hidden>From {workspace.name}</h3>
          <SegmentedControl aria-label={`From ${workspace.name}`} className="pictures themes" value={shown} onValueChange={pick} items={othersPictured} />
        </section>
      )}
      <div className="tune-acts">
        <Button variant={mine ? 'ghost' : 'secondary'} onClick={() => make(takeApart(chosenTheme(look), newId(), 'My theme'))}>
          Make a theme
        </Button>
        <OpenFile />
      </div>
      {draft && (
        <p>
          {draft.name} is not saved yet.{' '}
          <Button variant="link" onClick={() => make(draft)}>
            Carry on
          </Button>{' '}
          or{' '}
          <Button
            variant="link"
            onClick={() => {
              saveDraft(null);
              setDraft(null);
            }}
          >
            forget it
          </Button>
        </p>
      )}
    </>
  );
}

async function toFileOf(theme: Theme) {
  try {
    const picture = theme.own?.picture ? await pictureFile(theme.own.picture) : null;
    toastSaved(await saveDownload(await toFile(theme, picture), fileName(theme.name)));
  } catch (e) {
    toast.error(saveProblem(e));
  }
}

function More({ name, guest, offered, onOffer, onStop, onFile, onDelete }: { name: string; guest: boolean; offered: boolean; onOffer: () => void; onStop: () => void; onFile: () => void; onDelete: () => void }) {
  return (
    <DropdownMenu>
      <Hint label={`More for ${name}`}>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={`More for ${name}`} />}>
          <MoreHorizontal aria-hidden />
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" width="md">
        {!guest && <DropdownMenuItem onClick={onOffer}>{offered ? 'Give the workspace this version' : 'Offer it to the workspace'}</DropdownMenuItem>}
        {!guest && offered && <DropdownMenuItem onClick={onStop}>Stop offering it</DropdownMenuItem>}
        <DropdownMenuItem onClick={onFile}>Save as a file</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={onDelete}>
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A theme someone gave you as a file. It is on show before it is yours. */
function OpenFile() {
  const { wear } = useTheme();
  const keep = useKeep();
  const look = useLook();
  const field = useRef<HTMLInputElement>(null);
  const [found, setFound] = useState<Theme>();
  const [wrong, setWrong] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!found) return;
    // In this person's text size and corners, as it will be when it is kept.
    tryOn(withLook(found, look));
    return () => tryOn(null);
  }, [found, look]);

  async function open(file?: File) {
    if (!file) return;
    setWrong('');
    try {
      const { theme, picture } = await fromFile(file);
      const own = theme.own?.picture;
      setFound(own && picture ? { ...theme, own: { ...theme.own, picture: { ...own, ...pickFile(await here(picture)) } } } : theme);
    } catch (e) {
      setWrong(e instanceof Error ? e.message : errorText(e));
    }
  }
  async function take(theme: Theme) {
    setBusy(true);
    try {
      wear(asChoice(await keep(theme)));
      toast.success(`${theme.name} is yours`);
      setFound(undefined);
    } catch (e) {
      toast.error(errorText(e));
    }
    setBusy(false);
  }
  return (
    <>
      <Button variant="ghost" onClick={() => field.current?.click()}>
        Open a file
      </Button>
      <Input
        ref={field}
        type="file"
        accept=".json,application/json"
        aria-label="Theme file"
        className="hidden"
        tabIndex={-1}
        onChange={(e) => {
          void open(e.target.files?.[0]);
          e.target.value = '';
        }}
      />
      {wrong && (
        <p role="alert" className="tune-wrong">
          {wrong}
        </p>
      )}
      {found && (
        <div className="tune-found" role="group" aria-label={found.name}>
          <ThemePicture theme={found} />
          <p role="status">{found.name} is on show. Look round the app before you keep it.</p>
          <Button disabled={busy} onClick={() => void take(found)}>
            Keep it
          </Button>
          <Button variant="ghost" onClick={() => setFound(undefined)}>
            No thanks
          </Button>
        </div>
      )}
    </>
  );
}
const pickFile = ({ file, hash }: { file: string; hash: string }) => ({ file, hash });
