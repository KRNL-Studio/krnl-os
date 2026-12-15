import { useState, type ReactNode } from 'react';
import { Copyable } from '@/components/Copyable';
import { SegmentedControl } from '@/components/ui/segmented';
import {
  claudeMcpCommand,
  codexLoginCommand,
  codexMcpCommand,
  isLoopbackOrigin,
  KEY_ENV,
  MCP_NAME,
  mcpServerUrl,
} from './setupCommand';

type Client = 'claude-code' | 'codex' | 'other';
const CLIENTS: { value: Client; label: string }[] = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'other', label: 'Other apps' },
];

/** A recipe's line under its command: small and quiet, as the device dialog's are. */
const Note = ({ children }: { children: ReactNode }) => <p className="text-xs text-subtle-foreground">{children}</p>;

/**
 * How to add KRNL OS to an MCP client, one command to copy for each (M04): Claude Code, Codex, and the address for
 * any other app. With no key the client signs in through KRNL OS in the browser, where you pick the workspace and
 * access. With `apiKey`, a workspace API key, the command carries it and nobody signs in.
 */
export function ClientRecipe({ api, apiKey }: { api: string; apiKey?: string }) {
  // A key is for a bot or a script as often as for Claude Code, so it opens on the address and header.
  const [client, setClient] = useState<Client>(apiKey ? 'other' : 'claude-code');
  const url = mcpServerUrl(api);
  const here = isLoopbackOrigin(api);
  const header = `Authorization: Bearer ${apiKey ?? '<key>'}`;
  return (
    // One column that may be narrower than its widest word: a key is one long word, and on a phone it pushed the
    // commands and notes past the edge of the screen.
    <div className="grid grid-cols-1 gap-3">
      <SegmentedControl
        aria-label="MCP client"
        className="justify-self-start"
        value={client}
        onValueChange={setClient}
        items={CLIENTS.map((c) => (c.value === 'other' && apiKey ? { ...c, label: 'Any client' } : c))}
      />
      {client === 'claude-code' && (
        <>
          <Copyable text={claudeMcpCommand({ url, key: apiKey })} label="Claude Code command" />
          <Note>
            {apiKey
              ? `Run it in a terminal. Claude Code then has ${MCP_NAME} in every folder, as this key's agent, and keeps the key in ~/.claude.json. Your shell's history keeps it too.`
              : `Run it in a terminal. Then type /mcp in Claude Code, choose ${MCP_NAME} and sign in.${here ? ' Your browser asks you to review it in the KRNL OS app.' : ''}`}
          </Note>
        </>
      )}
      {client === 'codex' && (
        <>
          {apiKey && <Copyable text={`export ${KEY_ENV}=${apiKey}`} label="line that sets the key for Codex" />}
          <Copyable text={codexMcpCommand({ url, key: !!apiKey })} label="Codex command" />
          <Note>
            {apiKey
              ? `Codex keeps only the variable's name and reads the key from ${KEY_ENV} when it starts, so set it wherever your shell keeps its secrets.`
              : `Run it in a terminal. Codex opens your browser to sign in; if it does not, run ${codexLoginCommand}.`}
          </Note>
        </>
      )}
      {client !== 'other' && (
        <Note>
          Set up this computer with the device kit? It added {MCP_NAME} already, with chat and issues too, so skip this
          there: Claude Code has it, and Codex would replace it.
        </Note>
      )}
      {client === 'other' && (
        <>
          <Copyable text={url} label="server URL" />
          {apiKey ? (
            <>
              <Copyable text={header} label="header" />
              <Note>Any MCP client that speaks streamable HTTP: give it the address, and the key in this header.</Note>
            </>
          ) : (
            <Note>
              {here
                ? 'Any MCP client on this computer that signs in with OAuth: give it this address.'
                : 'In claude.ai, Claude Desktop or ChatGPT, add a custom connector with this address. Any MCP client that signs in with OAuth works the same way.'}
            </Note>
          )}
        </>
      )}
    </div>
  );
}
