export type ReconnectState =
  | {status: 'idle'}
  | {status: 'reconnecting'; attempt: number; maxAttempts: number}
  | {status: 'connected'}
  | {status: 'failed'; reason: string};

export interface ReconnectConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
}

const DEFAULT_CONFIG: ReconnectConfig = {
  maxAttempts: 3,
  baseDelayMs: 1000,
  maxDelayMs: 8000,
  backoffMultiplier: 2,
};

export class Reconnect {
  private config: ReconnectConfig;
  private onState: (state: ReconnectState) => void;
  private cancelled = false;
  private delayTimer: ReturnType<typeof setTimeout> | null = null;
  private delayResolve: (() => void) | null = null;

  constructor(
    onState: (state: ReconnectState) => void,
    config?: Partial<ReconnectConfig>,
  ) {
    this.onState = onState;
    this.config = {...DEFAULT_CONFIG, ...config};
  }

  // shouldContinue is re-checked before EACH attempt (and after each
  // failure/success) so the caller can stop the loop when intent changes
  // between attempts — e.g. the user hit Disconnect during a backoff, or a
  // connect to a different device replaced this session. cancel() alone
  // can't cover that: connect() resets intentionalDisconnect, so a stale
  // loop would silently undo the user's disconnect.
  async attempt(
    connectFn: () => Promise<void>,
    shouldContinue?: () => boolean,
  ): Promise<boolean> {
    this.cancelled = false;
    const wanted = () => !this.cancelled && (shouldContinue?.() ?? true);

    for (let i = 1; i <= this.config.maxAttempts; i++) {
      if (!wanted()) {
        this.onState({status: 'idle'});
        return false;
      }

      this.onState({status: 'reconnecting', attempt: i, maxAttempts: this.config.maxAttempts});

      try {
        await connectFn();
        if (!wanted()) {
          // Cancelled (or intent changed) while the connect was in flight —
          // report idle, not connected, so the caller treats this loop as
          // abandoned. The caller owns any cleanup of the fresh link.
          this.onState({status: 'idle'});
          return false;
        }
        this.onState({status: 'connected'});
        return true;
      } catch {
        if (!wanted()) {
          this.onState({status: 'idle'});
          return false;
        }

        if (i < this.config.maxAttempts) {
          const delay = Math.min(
            this.config.baseDelayMs * Math.pow(this.config.backoffMultiplier, i - 1),
            this.config.maxDelayMs,
          );
          await this.wait(delay);
        }
      }
    }

    this.onState({status: 'failed', reason: 'Max attempts reached'});
    return false;
  }

  cancel(): void {
    this.cancelled = true;
    if (this.delayTimer) {
      clearTimeout(this.delayTimer);
      this.delayTimer = null;
    }
    if (this.delayResolve) {
      this.delayResolve();
      this.delayResolve = null;
    }
  }

  private wait(ms: number): Promise<void> {
    return new Promise(resolve => {
      this.delayResolve = resolve;
      this.delayTimer = setTimeout(() => {
        this.delayTimer = null;
        this.delayResolve = null;
        resolve();
      }, ms);
    });
  }
}
