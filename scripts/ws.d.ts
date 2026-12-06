// ws は obs-websocket-js が連れてくる依存（型定義は入っていない）。偽の OBS（scripts/autopilot-fakes.ts）が使う分だけ緩く宣言する。
declare module "ws" {
  export interface WebSocket { send(data: string | Uint8Array): void; protocol: string; on(ev: string, fn: (...a: any[]) => void): void; terminate(): void }
  export class WebSocketServer {
    constructor(opts: any);
    on(ev: string, fn: (...a: any[]) => void): this;
    address(): any;
    close(cb?: () => void): void;
  }
}
