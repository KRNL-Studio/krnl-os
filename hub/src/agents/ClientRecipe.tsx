import { useState, type ReactNode } from 'react';
import { Copyable } from '@/components/Copyable';
import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented';
import { useIsMobile } from '@/hooks/use-mobile';
import { cn } from '@/lib/utils';
import { inDesktopWindow } from '@/shell/locality';
import {
  claudeMcpCommand,
  codexMcpCommand,
  cursorInstallLink,
  cursorMcpFile,
  homeAddress,
  isLoopbackOrigin,
  KEY_ENV,
  MCP_NAME,
  mcpServerUrl,
} from './setupCommand';

export type Client = 'claude-code' | 'codex' | 'cursor' | 'other';
const CLIENTS: { value: Client; label: string }[] = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'cursor', label: 'Cursor' },
  { value: 'other', label: 'Other apps' },
];

const Note = ({ children }: { children: ReactNode }) => <p className="text-base text-muted-foreground">{children}</p>;

type Options = { api?: string; apiKey?: string; hasDevice?: boolean };

/** One app's instructions, shared by first run and Your AIs. */
export function Recipe({ client, api = homeAddress().api, apiKey, hasDevice }: Options & { client: Client }) {
  const url = mcpServerUrl(api);
  const here = isLoopbackOrigin(api);
  const header = `Authorization: Bearer ${apiKey ?? '<key>'}`;
  if (client === 'other')
    return (
      <>
        <Copyable text={url} label="server URL" />
        {apiKey ? (
          <>
            <Copyable text={header} label="header" />
            <Note>Give the app this address and the key in this header.</Note>
          </>
        ) : (
          <>
            <Note>Paste this where the app asks for an MCP server.</Note>
            {here && (
              <Note>
                claude.ai, ChatGPT and Claude Desktop cannot reach a workspace on this computer. Use one on KRNL Cloud
                for those.
              </Note>
            )}
          </>
        )}
      </>
    );
  if (client === 'cursor') {
    // The desktop app opens no other app's address from its window, so there the file is the way in.
    const opens = !inDesktopWindow();
    return (
      <>
        {opens && (
          <>
            <Button className="justify-self-start" render={<a href={cursorInstallLink({ url, key: apiKey })} />}>
              Add to Cursor
            </Button>
            <Note>
              {apiKey
                ? 'Cursor asks before it adds it.'
                : 'Cursor asks first. Your browser then opens so you can sign in.'}
            </Note>
          </>
        )}
        <Copyable text={cursorMcpFile({ url, key: apiKey })} label="Cursor settings" />
        <Note>
          {opens
            ? 'If nothing opens, put this in ~/.cursor/mcp.json.'
            : 'Put this in ~/.cursor/mcp.json. Your browser then opens so you can sign in.'}
        </Note>
      </>
    );
  }
  const claude = client === 'claude-code';
  return (
    <>
      {apiKey && !claude && <Copyable text={`export ${KEY_ENV}=${apiKey}`} label="line that sets the key for Codex" />}
      <Copyable
        text={claude ? claudeMcpCommand({ url, key: apiKey }) : codexMcpCommand({ url, key: !!apiKey })}
        label={claude ? 'Claude Code command' : 'Codex command'}
      />
      <Note>
        {!apiKey
          ? 'Run this in a terminal. Your browser opens so you can sign in.'
          : claude
            ? `Claude Code keeps the key in ~/.claude.json. Your shell history keeps it too.`
            : `Codex reads the key from ${KEY_ENV} when it starts. Set it where your shell keeps its secrets.`}
      </Note>
      {hasDevice && (
        <Note>If you used the device kit on this computer, it already added {MCP_NAME}. Skip this command here.</Note>
      )}
    </>
  );
}

/**
 * How to add KRNL OS to an MCP client (M04): one command to copy for Claude Code and Codex, one button for Cursor, and the
 * address for any other app. With no key the client signs in through KRNL OS in the browser, where you pick the workspace and
 * access. With `apiKey`, a workspace API key, the command carries it and nobody signs in.
 */
export function ClientRecipe({ api, apiKey, hasDevice = false }: Options) {
  // A key is for a bot or a script as often as for Claude Code, so it opens on the address and header.
  const [client, setClient] = useState<Client>(apiKey ? 'other' : 'claude-code');
  const mobile = useIsMobile();
  return (
    // One column that may be narrower than its widest word: a key is one long word, and on a phone it pushed the
    // commands and notes past the edge of the screen.
    <div className="grid grid-cols-1 gap-3">
      {/* On a phone the choice fills the width, as every segmented control there does (spec 3.7), with more of it for a longer name. */}
      <SegmentedControl
        aria-label="MCP client"
        className={mobile ? '*:data-[slot=segment]:flex-auto' : 'justify-self-start'}
        block={mobile}
        value={client}
        onValueChange={setClient}
        items={CLIENTS.map((c) => (c.value === 'other' && apiKey ? { ...c, label: 'Any client' } : c))}
      />
      {/* Every recipe lies in one cell and only the chosen one shows, so the box is as tall as the tallest and the
          choice above it stays where it is as you switch. A hidden recipe is out of reach of the keyboard and a
          screen reader. */}
      <div data-slot="client-recipes" className="grid grid-cols-1">
        {CLIENTS.map(({ value }) => (
          <div
            key={value}
            data-client={value}
            data-chosen={value === client ? '' : undefined}
            className={cn(
              'col-start-1 row-start-1 grid min-w-0 grid-cols-1 content-start gap-3',
              value !== client && 'invisible',
            )}
          >
            <Recipe client={value} api={api} apiKey={apiKey} hasDevice={hasDevice} />
          </div>
        ))}
      </div>
    </div>
  );
}
