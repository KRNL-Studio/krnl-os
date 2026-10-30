/* The part of `ws` the Realtime stand-in uses (realtimeStandin.ts). Declared here rather than adding
   @types/ws for one file that only the verify instance runs. */
declare module 'ws' {
  import type { IncomingMessage } from 'node:http';
  import type { Duplex } from 'node:stream';

  export type RawData = Buffer | ArrayBuffer | Buffer[];

  export class WebSocket {
    readonly OPEN: 1;
    readonly readyState: number;
    send(data: string | Buffer): void;
    on(event: 'message', listener: (data: RawData, isBinary: boolean) => void): this;
    on(event: 'close', listener: () => void): this;
  }

  export class WebSocketServer {
    constructor(options: { noServer: true });
    on(event: 'connection', listener: (ws: WebSocket, req: IncomingMessage) => void): this;
    emit(event: 'connection', ws: WebSocket, req: IncomingMessage): boolean;
    handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, done: (ws: WebSocket) => void): void;
  }
}
