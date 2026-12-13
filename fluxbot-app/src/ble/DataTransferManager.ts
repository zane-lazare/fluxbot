import {ChunkAssembler} from './ChunkAssembler';
import {parseCycleRecord} from './CycleParser';
import {TransferState, CycleResult, CycleRecord} from '../models/types';
import type {CycleGeometry} from '../data/deployments';
import {computeFluxResult} from '../data/fluxCalc';
import {CARD_SWAP_MESSAGE, isCardSwapReloadError} from '../data/cycleRestart';
import {
  CycleFileIdentity,
  FILE_VERSION_V3,
  IDENTITY_READ_FAILED_MESSAGE,
  NEEDS_CONVERSION_MESSAGE,
  NO_DATA_FILE_MESSAGE,
} from './fileIdentity';
import {
  CYCLE_TO_END,
  DataFileEntry,
  FILE_GONE_MESSAGE,
  FILE_LIST_FAILED_MESSAGE,
  FileKey,
  FileKind,
  UPDATE_FIRMWARE_MESSAGE,
  currentEntry,
  entryKey,
  findEntry,
  isInvalidLengthError,
  notDownloadableReason,
  sameFile,
} from './fileList';

const CHUNK_TIMEOUT_MS = 30000;

export const FILE_CHANGED_MESSAGE =
  "The unit's data file changed during the download (was the card swapped?), so the download stopped. Cycles already downloaded are kept; reconnect and download again.";

// A download refused on the unit's file list or identity; its message is
// shown as is.
class IdentityRefusal extends Error {}

/** Which file to download from: the unit's current file, or one by identity. */
export type DownloadTarget = {kind: 'current'} | {kind: 'file'; key: FileKey};

// A download target resolved against the unit's 0x002C list.
interface ResolvedFile {
  entry: DataFileEntry;
  file: CycleFileIdentity;
  /** The connected unit wrote the file. */
  own: boolean;
}

// Deployment and chamber geometry for each stored cycle, by start time
// (deployments.geometryForCycles in the app).
export type GeometryForCycles = (
  mac: string,
  cycles: ReadonlyArray<{cycleNumber: number; startTimestamp: number}>,
) => Promise<Map<number, CycleGeometry>>;

interface BufferedCycle {
  cycleNum: number;
  cycle: CycleRecord | null;  // null if parse failed
  crcValid: boolean;
  sampleCount: number;
}

export class DataTransferManager {
  private static activeCount = 0;
  /** True while any transfer has started and not yet finalized. */
  static isAnyActive(): boolean {
    return DataTransferManager.activeCount > 0;
  }

  private counted = false;
  private assembler = new ChunkAssembler();
  private subscription: {remove: () => Promise<void>} | null = null;
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  // Set by setReconnectPending(true) while the link is down and a reconnect
  // is pending: the chunk timer stays off until the reconnect's outcome.
  private reconnectPending = false;
  private state: TransferState;
  private onStateChange: (state: TransferState) => void;
  private ble: any;
  private db: any;
  private mac: string;
  private cancelled = false;
  private flushing = false;
  private flushScheduled = false;
  private flushPromise: Promise<void> | null = null;
  private allChunksReceived = false;
  private finalized = false;
  private lastCompleteCycle: number = 0;
  private cycleBuffer: BufferedCycle[] = [];
  private geometryForCycles: GeometryForCycles;
  private skipLastCollected: boolean;
  // The data file this transfer downloads from, resolved from 0x002C at
  // start; every stored cycle is keyed on it.
  private file: CycleFileIdentity | null = null;
  // The connected unit wrote the file (else its cycles go under the writer).
  private own = true;
  // The file is the unit's current one (kind 0), whose progress is the
  // unit's last_collected pointer.
  private isCurrent = true;
  // Cycles stored CRC-valid this session, which get a flux pass. A
  // CRC-invalid cycle keeps NULL flux: its zero-filled holes would pass the
  // trust filters and fit a misleading line.
  private storedCycleNumbers: number[] = [];
  // Every cycle written this session (CRC-valid or not) and its start time:
  // each is assigned its deployment and that deployment's geometry.
  private storedStarts = new Map<number, number>();

  constructor(
    ble: any,
    db: any,
    mac: string,
    onStateChange: (state: TransferState) => void,
    geometryForCycles?: GeometryForCycles,
    options?: {skipLastCollected?: boolean},
  ) {
    this.ble = ble;
    this.db = db;
    this.mac = mac;
    this.onStateChange = onStateChange;
    this.geometryForCycles = geometryForCycles ?? (async () => new Map<number, CycleGeometry>());
    this.skipLastCollected = options?.skipLastCollected ?? false;
    this.state = {
      status: 'idle',
      startCycle: 0,
      endCycle: 0,
      currentCycle: 0,
      totalCycles: 0,
      completedCycles: 0,
      savedCycles: 0,
      receivedCycles: 0,
      bytesReceived: 0,
      cycleResults: [],
    };
  }

  /**
   * Download cycles startCycle..endCycle of the target file (the unit's
   * current file by default). endCycle may be CYCLE_TO_END for a file whose
   * count is not known yet.
   */
  async start(
    startCycle: number,
    endCycle: number,
    target: DownloadTarget = {kind: 'current'},
  ): Promise<void> {
    this.cancelled = false;
    this.writerRowReady = false;
    if (!this.counted) {
      this.counted = true;
      DataTransferManager.activeCount++;
    }
    this.allChunksReceived = false;
    this.finalized = false;
    this.assembler.reset();
    this.cycleBuffer = [];
    this.flushing = false;
    this.flushScheduled = false;
    this.flushPromise = null;
    this.lastCompleteCycle = 0;
    this.storedCycleNumbers = [];
    this.storedStarts = new Map();
    this.file = null;
    this.own = true;
    this.isCurrent = target.kind === 'current';

    // Unknown until the count is known (a file the unit has not scanned yet).
    const totalCycles = endCycle === CYCLE_TO_END ? 0 : endCycle - startCycle + 1;

    this.updateState({
      status: 'downloading',
      startCycle,
      endCycle,
      currentCycle: startCycle,
      totalCycles,
      completedCycles: 0,
      savedCycles: 0,
      receivedCycles: 0,
      bytesReceived: 0,
      cycleResults: [],
      errorMessage: undefined,
      pointerNotUpdated: undefined,
      geometryNotSet: undefined,
      wrongIndexChunks: undefined,
      foreignWriter: undefined,
    });

    // A failed subscribe/request ends the run in the 'error' state instead
    // of rejecting: the caller is a button press with nowhere to catch it,
    // and the screen already renders errorMessage.
    try {
      // Find the file in the unit's list by identity, keyed on it.
      const resolved = await this.resolveFile(target);
      this.file = resolved.file;
      this.own = resolved.own;
      this.isCurrent = resolved.entry.kind === FileKind.Current;
      if (!this.own) this.updateState({foreignWriter: resolved.file.writerAddr});
      const count = resolved.entry.cycleCount;
      if (count !== null && endCycle > count) {
        this.updateState({
          endCycle: count,
          totalCycles: Math.max(0, count - startCycle + 1),
        });
      }
      if (this.cancelled) return;
      this.assembler.reset(resolved.entry.index);
      this.subscription = await this.ble.subscribeCycleData(
        this.mac,
        (data: Uint8Array) => this.onNotification(data),
      );

      this.resetTimeout();
      await this.ble.requestCycleRange(this.mac, resolved.entry.index, startCycle, endCycle);
    } catch (err) {
      console.error('Transfer: start failed:', err);
      this.cancelled = true;
      this.cleanup();
      this.finalize(
        'error',
        err instanceof IdentityRefusal
          ? err.message
          : isCardSwapReloadError(err)
            ? CARD_SWAP_MESSAGE
            : isInvalidLengthError(err)
              ? UPDATE_FIRMWARE_MESSAGE
              : `Could not start download: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Read 0x002C and find the target by identity (never by index). For a file
  // this unit wrote, 0x002A also gives the unit's settings fields; for its
  // current file the two reads must name the same file.
  private async resolveFile(target: DownloadTarget): Promise<ResolvedFile> {
    const read = await this.ble.readDataFiles(this.mac);
    if (read.kind === 'card-swap') throw new IdentityRefusal(CARD_SWAP_MESSAGE);
    if (read.kind === 'missing') throw new IdentityRefusal(UPDATE_FIRMWARE_MESSAGE);
    if (read.kind !== 'ok') throw new IdentityRefusal(FILE_LIST_FAILED_MESSAGE);
    const entry =
      target.kind === 'current' ? currentEntry(read.list) : findEntry(read.list, target.key);
    if (!entry) {
      throw new IdentityRefusal(target.kind === 'current' ? NO_DATA_FILE_MESSAGE : FILE_GONE_MESSAGE);
    }
    const key = entryKey(entry);
    if (!entry.downloadable || key === null) {
      throw new IdentityRefusal(
        entry.kind === FileKind.Current
          ? NEEDS_CONVERSION_MESSAGE
          : `${notDownloadableReason(entry)}. Nothing was downloaded.`,
      );
    }
    const own = key.writerAddr.toUpperCase() === this.mac.toUpperCase();
    const file: CycleFileIdentity = {
      writerAddr: key.writerAddr,
      createdTimestamp: key.createdTimestamp,
      createdRtcSet: entry.createdRtcSet === true,
      deviceIdHash: null,
      settingsHash: null,
      settingsSince: null,
      settingsSinceRtcSet: null,
      geometrySource: null,
    };
    if (own) {
      const idRead = await this.ble.readDataFileIdentity(this.mac);
      if (idRead.kind === 'card-swap') throw new IdentityRefusal(CARD_SWAP_MESSAGE);
      if (idRead.kind !== 'ok') throw new IdentityRefusal(IDENTITY_READ_FAILED_MESSAGE);
      const id = idRead.identity;
      const sameAsList =
        id.fileVersion === FILE_VERSION_V3 &&
        id.writerAddr !== null &&
        id.createdTimestamp !== null &&
        sameFile({writerAddr: id.writerAddr, createdTimestamp: id.createdTimestamp}, key);
      if (entry.kind === FileKind.Current && !sameAsList) {
        throw new IdentityRefusal(FILE_CHANGED_MESSAGE);
      }
      // The settings fields describe the unit's settings since settingsSince
      // (settingsForCycle applies them per cycle); the device ID hash is the
      // current file's header field.
      file.settingsHash = id.settingsHash;
      file.settingsSince = id.settingsSince;
      file.settingsSinceRtcSet = id.settingsSinceRtcSet;
      file.geometrySource = id.geometrySource;
      if (sameAsList) file.deviceIdHash = id.deviceIdHash;
    }
    return {entry, file, own};
  }

  /** The data file this transfer downloads from (null before a successful start). */
  getFile(): CycleFileIdentity | null {
    return this.file;
  }

  cancel(): void {
    this.cancelled = true;
    this.cleanup();
    // Anything buffered but not yet flushed is genuinely dropped — a
    // flush scheduled before the cancel finds an empty buffer. (A flush
    // already mid-drain still lands; the flux pass below waits for it.)
    this.cycleBuffer = [];
    if (this.finalized) return; // idempotent — the flux pass already ran
    this.finalize('cancelled');
    // Cycles stored this session still need flux, or they keep NULL flux
    // until a later full download. Chained on the in-flight flush (if any)
    // so the pass can't read storedCycleNumbers before a mid-drain batch
    // lands. No pointer write — pointer semantics on cancel stay as-is
    // (next sync resumes from last_collected).
    (this.flushPromise ?? Promise.resolve())
      .then(() => this.computeAllFlux())
      .catch(err =>
        console.error('Transfer: flux pass after cancel failed:', err),
      );
  }

  /**
   * The link dropped and a reconnect is pending (true): stop the chunk timer,
   * so the transfer waits for the reconnect's outcome (resume() on success,
   * savePartial() on failure) instead of ending as a chunk timeout while the
   * reconnect is still running. False (the reconnect loop was abandoned)
   * re-arms the timer, so the transfer cannot wait forever.
   */
  setReconnectPending(pending: boolean): void {
    if (this.cancelled || this.finalized) return;
    if (pending) {
      this.reconnectPending = true;
      if (this.timeoutTimer) {
        clearTimeout(this.timeoutTimer);
        this.timeoutTimer = null;
      }
    } else if (this.reconnectPending) {
      // Only a timer this stopped is re-armed (an 'idle' may also arrive
      // with no reconnect pending, e.g. before the transfer starts).
      this.reconnectPending = false;
      this.resetTimeout();
    }
  }

  resume(): boolean {
    const wasPending = this.reconnectPending;
    this.reconnectPending = false;
    // Cancel means cancelled: a reconnect success arriving after the user
    // cancelled (or after the transfer already finalized) must not silently
    // restart the download.
    if (this.cancelled || this.finalized) {
      return false;
    }
    if (this.lastCompleteCycle >= this.state.endCycle) {
      // Nothing to ask for; re-arm the timer a pending reconnect stopped,
      // so a transfer still waiting on its final chunk cannot hang.
      if (wasPending) this.resetTimeout();
      return false;
    }

    const resumeStart = this.lastCompleteCycle > 0
      ? this.lastCompleteCycle + 1
      : this.state.startCycle;

    // Tear down any prior subscription/timeout before re-subscribing —
    // otherwise both listeners parse every chunk after a reconnect.
    this.cleanup();

    this.allChunksReceived = false;
    this.cycleBuffer = [];
    this.flushing = false;
    this.flushScheduled = false;

    this.updateState({
      status: 'downloading',
      errorMessage: undefined,
      resumedFromCycle: resumeStart,
    });

    (async () => {
      // The unit may have adopted another card while the link was down: a
      // resume must still find the file this transfer started on, by its
      // identity (its list index may differ).
      const read = await this.ble.readDataFiles(this.mac);
      if (read.kind === 'card-swap') throw new IdentityRefusal(CARD_SWAP_MESSAGE);
      if (read.kind !== 'ok') throw new IdentityRefusal(FILE_LIST_FAILED_MESSAGE);
      const entry = this.file ? findEntry(read.list, this.file) : null;
      if (!entry || !entry.downloadable) {
        throw new IdentityRefusal(FILE_CHANGED_MESSAGE);
      }
      if (this.cancelled) return;
      if (entry.cycleCount !== null && resumeStart > entry.cycleCount) {
        // Nothing left to ask for: finish with what is stored.
        this.allChunksReceived = true;
        this.scheduleFlush();
        return;
      }
      this.assembler.reset(entry.index);
      this.subscription = await this.ble.subscribeCycleData(
        this.mac,
        (data: Uint8Array) => this.onNotification(data),
      );
      this.resetTimeout();
      await this.ble.requestCycleRange(this.mac, entry.index, resumeStart, this.state.endCycle);
    })().catch(err => {
      console.error('Transfer: resume failed:', err);
      // Same teardown semantics as cancel(): block stray notifications,
      // drop anything buffered but not yet flushed.
      this.cancelled = true;
      this.cleanup();
      this.cycleBuffer = [];
      if (this.finalized) return;
      this.finalize('error', err instanceof IdentityRefusal ? err.message : 'Resume failed');
      // Cycles stored before the failed resume still need flux (same gap
      // as cancel), waiting out a mid-drain flush; no pointer write on
      // the error path.
      (this.flushPromise ?? Promise.resolve())
        .then(() => this.computeAllFlux())
        .catch(e =>
          console.error('Transfer: flux pass after failed resume failed:', e),
        );
    });

    return true;
  }

  async savePartial(): Promise<void> {
    this.cancelled = true;
    this.cleanup();
    // Flush anything remaining. If a scheduled flush is already mid-drain,
    // runFlush hands back its promise, so we genuinely wait for the in-flight
    // batch to land — cycles it stores get flux and count toward the pointer.
    await this.runFlush();
    await this.finalizeTransfer(
      'cancelled',
      `Partial save — ${this.state.savedCycles} of ${this.state.totalCycles} cycles`,
    );
  }

  private onNotification(data: Uint8Array): void {
    if (this.cancelled) return;
    this.resetTimeout();
    this.updateState({
      bytesReceived: this.state.bytesReceived + data.length,
    });

    const event = this.assembler.onChunk(data);
    if (!event) return;

    if (event.type === 'keepAlive') return; // the unit is scanning the file
    if (event.type === 'wrongIndex') {
      console.error(`Transfer: dropped a chunk for another file (cycle ${event.cycleNum})`);
      this.updateState({wrongIndexChunks: (this.state.wrongIndexChunks ?? 0) + 1});
      return;
    }
    if (event.type === 'end') {
      // The unit's end marker: the transfer ended without a final record
      // chunk (nothing in range, or a read error). Finish with what arrived.
      this.allChunksReceived = true;
      if (this.timeoutTimer) {
        clearTimeout(this.timeoutTimer);
        this.timeoutTimer = null;
      }
      this.scheduleFlush();
      return;
    }

    if (event.type === 'chunkReceived') {
      this.updateState({currentCycle: event.cycleNum});
      return;
    }

    // Parse immediately — cheap CPU work, keeps raw bytes out of the buffer
    let cycle: CycleRecord | null = null;
    try {
      cycle = parseCycleRecord(event.data!, event.cycleNum);
    } catch (err) {
      console.error(`Transfer: cycle ${event.cycleNum} parse failed:`, err);
    }

    this.cycleBuffer.push({
      cycleNum: event.cycleNum,
      cycle,
      crcValid: cycle?.crcValid ?? false,
      sampleCount: cycle ? cycle.baselineCount + cycle.burstCount : 0,
    });

    this.updateState({
      receivedCycles: this.state.receivedCycles + 1,
    });

    if (!event.moreCycles) {
      this.allChunksReceived = true;
      if (this.timeoutTimer) {
        clearTimeout(this.timeoutTimer);
        this.timeoutTimer = null;
      }
    }

    // Always schedule a flush when a cycle completes. scheduleFlush coalesces
    // multiple triggers into one microtask, so rapid BLE arrivals still batch.
    this.scheduleFlush();
  }

  // Schedule a flush on the next microtask. Coalesces multiple triggers
  // (e.g. rapid BLE notifications) into a single flush invocation.
  private scheduleFlush(): void {
    if (this.flushScheduled || this.flushing) return;
    this.flushScheduled = true;
    Promise.resolve().then(() => this.runFlush()).catch(err =>
      console.error('Transfer: flush failed:', err),
    );
  }

  // Drain the buffer completely, then check whether to finalize.
  // Does NOT gate on this.cancelled — cancelled prevents new data from
  // arriving via onNotification, but data already in the buffer must
  // still be flushed (e.g. handleTimeout, savePartial).
  private runFlush(): Promise<void> {
    this.flushScheduled = false;
    if (this.flushing) {
      // A flush is already mid-drain — hand back its promise so callers
      // that need "everything buffered is on disk" (savePartial,
      // handleTimeout) actually wait for it instead of returning early.
      return this.flushPromise ?? Promise.resolve();
    }
    this.flushPromise = this.doFlush();
    return this.flushPromise;
  }

  private async doFlush(): Promise<void> {
    if (this.cycleBuffer.length === 0) {
      // Nothing to flush — but maybe we should finalize
      if (this.allChunksReceived && !this.finalized) {
        this.cleanup();
        await this.finalizeTransfer('complete');
      }
      return;
    }

    this.flushing = true;
    try {
      // Keep draining until buffer is empty. Data can arrive
      // from BLE during an await, so we loop.
      while (this.cycleBuffer.length > 0) {
        const batch = this.cycleBuffer;
        this.cycleBuffer = [];
        await this.processBatch(batch);
      }
    } finally {
      this.flushing = false;
    }

    // After drain: finalize if all chunks received and buffer still empty
    if (this.allChunksReceived && this.cycleBuffer.length === 0 && !this.finalized) {
      this.cleanup();
      await this.finalizeTransfer('complete');
    } else if (this.cycleBuffer.length > 0) {
      // Data arrived during finalize/flux pass — schedule another flush
      this.scheduleFlush();
    }
  }

  // The shared finalize tail: flux for everything stored this session, then
  // the pointer advance, then the terminal state. Guarded on this.finalized
  // so a flush that already finalized (e.g. as 'complete' while savePartial
  // awaited it) doesn't run the tail twice.
  private async finalizeTransfer(
    status: 'complete' | 'error' | 'cancelled',
    errorMessage?: string,
  ): Promise<void> {
    if (this.finalized) return;
    await this.computeAllFlux();
    // The unit's pointer covers its own current file only; progress in any
    // other file is read from the cycles stored for it.
    if (!this.skipLastCollected && this.isCurrent && this.own) {
      await this.writeLastCollected();
    }
    this.finalize(status, errorMessage);
  }

  private async processBatch(batch: BufferedCycle[]): Promise<void> {
    const results: CycleResult[] = [];
    const parsedCycles = batch.filter(b => b.cycle !== null);

    if (parsedCycles.length > 0) {
      try {
        const outcome = await this.db.insertCycleBatch(
          await this.storageMac(),
          this.file,
          parsedCycles.map(b => b.cycle!),
        );
        // Cycles the DB kept (stored copy is CRC-valid, incoming isn't) are
        // not re-stored — don't queue them for a flux recompute.
        const kept = new Set<number>(outcome?.skippedCycleNumbers ?? []);
        const onCard = new Set<number>(outcome?.corruptOnCardNumbers ?? []);
        for (const b of parsedCycles) {
          const keptCycle = kept.has(b.cycleNum);
          results.push({
            cycleNumber: b.cycleNum,
            // A kept cycle means the local copy of this file's cycle is
            // CRC-verified (the DB refused the corrupt re-download), so the
            // pointer may advance and the summary should not claim corruption.
            crcValid: keptCycle ? true : b.crcValid,
            sampleCount: b.sampleCount,
            stored: true,
            ...(onCard.has(b.cycleNum) ? {corruptOnCard: true} : {}),
          });
          this.lastCompleteCycle = b.cycleNum;
          if (!keptCycle && !onCard.has(b.cycleNum)) {
            this.storedStarts.set(b.cycleNum, b.cycle!.startTimestamp);
            if (b.crcValid) this.storedCycleNumbers.push(b.cycleNum);
          }
        }
        if (kept.size > 0) {
          console.log(`Transfer: kept ${kept.size} previously-valid cycle(s) over corrupt re-downloads`);
        }
      } catch (err) {
        console.error('Transfer: batch insert failed, falling back:', err);
        for (const b of parsedCycles) {
          try {
            const single = await this.db.insertCycle(await this.storageMac(), this.file, b.cycle!);
            const keptSingle = (single?.skippedCrcDowngrade ?? 0) > 0;
            const onCardSingle = (single?.corruptOnCardNumbers ?? []).includes(b.cycleNum);
            results.push({
              cycleNumber: b.cycleNum,
              // Kept = local copy is CRC-verified; see the batch path above.
              crcValid: keptSingle ? true : b.crcValid,
              sampleCount: b.sampleCount,
              stored: true,
              ...(onCardSingle ? {corruptOnCard: true} : {}),
            });
            this.lastCompleteCycle = b.cycleNum;
            if (!keptSingle) {
              if (!onCardSingle) this.storedStarts.set(b.cycleNum, b.cycle!.startTimestamp);
              if (b.crcValid) this.storedCycleNumbers.push(b.cycleNum);
            } else {
              console.log(`Transfer: kept previously-valid cycle ${b.cycleNum} over a corrupt re-download`);
            }
          } catch (singleErr) {
            console.error(`Transfer: cycle ${b.cycleNum} single insert failed:`, singleErr);
            results.push({
              cycleNumber: b.cycleNum,
              crcValid: b.crcValid,
              sampleCount: b.sampleCount,
              stored: false,
            });
          }
        }
      }
    }

    // Add results for parse-failed cycles
    for (const b of batch.filter(entry => entry.cycle === null)) {
      results.push({
        cycleNumber: b.cycleNum,
        crcValid: false,
        sampleCount: 0,
        stored: false,
      });
    }

    this.updateState({
      completedCycles: this.state.completedCycles + batch.length,
      savedCycles: this.state.savedCycles + results.filter(r => r.stored).length,
      currentCycle: batch[batch.length - 1].cycleNum,
      cycleResults: [...this.state.cycleResults, ...results],
    });
  }

  // Assign each cycle stored this session to its deployment, store that
  // deployment's geometry on the cycle, and compute flux with it (blank when
  // the geometry is not set). CRC-invalid cycles get a deployment but no flux.
  private async computeAllFlux(): Promise<void> {
    if (this.storedStarts.size === 0 || !this.file) return;
    const file = this.file;
    const inFile = 'file_writer = ? AND file_created = ? AND cycle_number = ?';
    try {
      // Another unit's cycles get no deployment or geometry automatically,
      // and so no flux, until the user assigns them.
      const geoms = this.own
        ? await this.geometryForCycles(
            this.mac,
            [...this.storedStarts].map(([cycleNumber, startTimestamp]) => ({cycleNumber, startTimestamp})),
          )
        : new Map<number, CycleGeometry>();
      const updates: [string, any[]][] = [];
      let notSet = false;

      for (const cycleNum of this.storedStarts.keys()) {
        const g = geoms.get(cycleNum) ?? {deploymentId: null, volumeMl: null, areaCm2: null};
        updates.push([
          `UPDATE cycles SET deployment_id = ?, chamber_volume_ml = ?, chamber_area_cm2 = ? WHERE ${inFile}`,
          [g.deploymentId, g.volumeMl, g.areaCm2, file.writerAddr, file.createdTimestamp, cycleNum],
        ]);
        if (!this.storedCycleNumbers.includes(cycleNum)) continue;
        if (g.volumeMl === null || g.areaCm2 === null) notSet = true;
        try {
          const row = await this.db.getCycleInFile(file, cycleNum);
          if (!row) continue;
          const samples = await this.db.getSamplesTyped(row.id);
          const burstSamples = samples.filter((s: any) => s.phase === 'burst');
          if (burstSamples.length >= 2) {
            const fluxResult = computeFluxResult(burstSamples, g.volumeMl ?? 0, g.areaCm2 ?? 0);
            updates.push([
              `UPDATE cycles SET flux_umol = ?, slope_ppm_min = ?, r_squared = ? WHERE id = ?`,
              [fluxResult.flux, fluxResult.slope, fluxResult.r2, row.id],
            ]);
          }
        } catch (e) {
          console.error(`Transfer: cycle ${cycleNum} flux computation failed:`, e);
        }
      }

      if (updates.length > 0) {
        await this.db.sqlBatch(updates);
      }
      if (notSet && this.own) this.updateState({geometryNotSet: true});
    } catch (e) {
      console.error('Transfer: flux computation pass failed:', e);
    }
  }

  // The device row a stored cycle belongs to: the writer of its file. A
  // writer the app has not seen gets a row named by its address.
  private writerRowReady = false;
  private async storageMac(): Promise<string> {
    if (this.own || !this.file) return this.mac;
    if (!this.writerRowReady) {
      await this.db.ensureWriterDevice(this.file.writerAddr);
      this.writerRowReady = true;
    }
    return this.file.writerAddr;
  }

  private async writeLastCollected(): Promise<void> {
    // Advance only to the highest cycle N where every cycle from
    // startCycle..N was stored with a valid CRC — a skipped or corrupt
    // cycle must stay pending so the next sync re-offers it. The exception
    // is a cycle corrupt on the card (the same bad bytes twice): another
    // download cannot fix it, so it must not hold the pointer back forever.
    const okByNumber = new Map<number, boolean>();
    for (const r of this.state.cycleResults) {
      okByNumber.set(r.cycleNumber, r.stored && (r.crcValid || !!r.corruptOnCard));
    }
    let last = 0;
    for (let n = this.state.startCycle; n <= this.state.endCycle; n++) {
      if (!okByNumber.get(n)) break;
      last = n;
    }
    if (last === 0) return;

    // The device pointer is the record: the local copy follows it only
    // after a successful device write. A failed guard read or write leaves
    // both alone and flags the summary, since the next sync re-offers the
    // same cycles.
    try {
      // Never rewind the device pointer on a re-download of an older range.
      // A failed guard read (null) means we cannot know the device pointer —
      // do nothing, on the device AND in the local DB. Writing anyway is
      // exactly how the pointer got rewound in the field.
      const current = await this.ble.readLastCollected(this.mac);
      if (current === null) {
        console.log('Transfer: lastCollected guard read failed — skipping pointer update');
        this.updateState({pointerNotUpdated: true});
        return;
      }
      if (last <= current) return;
      await this.ble.writeLastCollected(this.mac, last);
    } catch (err) {
      console.error('Transfer: lastCollected write failed:', err);
      this.updateState({pointerNotUpdated: true});
      return;
    }
    try {
      await this.db.updateLastCollected(this.mac, last);
    } catch (err) {
      console.error('Transfer: local lastCollected update failed:', err);
    }
  }

  private resetTimeout(): void {
    if (this.allChunksReceived || this.reconnectPending) return;
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);
    this.timeoutTimer = setTimeout(() => {
      this.handleTimeout().catch(err =>
        console.error('Transfer: handleTimeout failed:', err),
      );
    }, CHUNK_TIMEOUT_MS);
  }

  private async handleTimeout(): Promise<void> {
    this.cancelled = true;
    this.cleanup();
    // Flush whatever's in the buffer (or wait for the flush already
    // draining it), then run the shared finalize tail.
    await this.runFlush();
    await this.finalizeTransfer('error', 'Chunk timeout (30s)');
  }

  private cleanup(): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    if (this.subscription) {
      this.subscription.remove();
      this.subscription = null;
    }
    this.assembler.reset();
  }

  private finalize(
    status: 'complete' | 'error' | 'cancelled',
    errorMessage?: string,
  ): void {
    if (this.finalized) return;
    this.finalized = true;
    if (this.counted) {
      this.counted = false;
      DataTransferManager.activeCount--;
    }
    this.updateState({status, errorMessage});
  }

  private updateState(partial: Partial<TransferState>): void {
    this.state = {...this.state, ...partial};
    this.onStateChange({...this.state});
  }
}
