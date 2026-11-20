import { afterEach, describe, expect, it } from 'vitest';
import { answerConfirm, confirmAction, setConfirmHost, type ConfirmAsk } from '../src/lib/confirm';

// confirmAction replaced window.confirm (KOB-166). <ConfirmHost> shows each question and calls answerConfirm:
// true from the confirm button, false from Cancel and Escape (both close the AlertDialog through onOpenChange).

const ask = (title: string): ConfirmAsk => ({ title, confirmLabel: 'Remove', destructive: true });

function host() {
  const shown: string[] = [];
  setConfirmHost((a) => shown.push(a.title));
  return shown;
}

afterEach(() => setConfirmHost(null));

describe('confirmAction', () => {
  it('answers false at once when no host is mounted', async () => {
    await expect(confirmAction(ask('Remove the site?'))).resolves.toBe(false);
  });

  it('shows the question and resolves true when the person confirms', async () => {
    const shown = host();
    const answer = confirmAction(ask('Remove the site?'));
    expect(shown).toEqual(['Remove the site?']);
    answerConfirm(true);
    await expect(answer).resolves.toBe(true);
  });

  it('resolves false on Cancel or Escape, and the close after a confirm changes nothing', async () => {
    host();
    const cancelled = confirmAction(ask('Release held runs?'));
    answerConfirm(false);
    await expect(cancelled).resolves.toBe(false);

    const confirmed = confirmAction(ask('Release held runs?'));
    answerConfirm(true);
    answerConfirm(false); // the dialog closing afterwards
    await expect(confirmed).resolves.toBe(true);
  });

  it('answers an open question false when a second one is asked', async () => {
    const shown = host();
    const first = confirmAction(ask('Disconnect one?'));
    const second = confirmAction(ask('Disconnect two?'));
    await expect(first).resolves.toBe(false);
    expect(shown).toEqual(['Disconnect one?', 'Disconnect two?']);
    answerConfirm(true);
    await expect(second).resolves.toBe(true);
  });

  it('answers the open question false when the host unmounts', async () => {
    host();
    const open = confirmAction(ask('Remove the site?'));
    setConfirmHost(null);
    await expect(open).resolves.toBe(false);
  });
});
