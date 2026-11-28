import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import {
  isTransferLeg,
  createRoutingWorkerHandler,
  loadWasmModule,
  instantiateDeriveeCore,
  findCandidateStops,
  TRIP_TRANSFER,
  ROUTE_TRANSFER,
  type DeriveeWasmModule,
} from '../routingEngine.ts';
import type { RoutingWorkerOutgoingMessage } from '../../types/routing.ts';

const require = createRequire(import.meta.url);
const DeriveeCoreModule = require('../../../public/wasm/derivee_core.js');

describe('M3b Routing Worker Regression Tests', () => {
  describe('Bug 1: Init failure propagation (no hang on empty or corrupt wasm)', () => {
    it('posts ERROR when fed an empty wasm binary through the init path', async () => {
      const messages: RoutingWorkerOutgoingMessage[] = [];
      const handler = createRoutingWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        loadWasm: () =>
          loadWasmModule({
            factory: DeriveeCoreModule,
            wasmBinary: new Uint8Array(0),
          }),
      });

      // Execute init message through the worker orchestration
      await handler({ type: 'INIT' });

      assert.strictEqual(messages.length, 1, 'Worker must post exactly 1 message');
      assert.strictEqual(messages[0].type, 'ERROR', 'Worker must post ERROR, not hang or post READY');
      if (messages[0].type === 'ERROR') {
        assert.match(
          messages[0].message,
          /BufferSource|empty/i,
          `Expected empty buffer error message, got: ${messages[0].message}`
        );
      }
    });

    it('posts ERROR when fed a corrupt wasm binary through the init path', async () => {
      const messages: RoutingWorkerOutgoingMessage[] = [];
      const handler = createRoutingWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        loadWasm: () =>
          loadWasmModule({
            factory: DeriveeCoreModule,
            wasmBinary: new Uint8Array([0x00, 0x11, 0x22, 0x33]),
          }),
      });

      await handler({ type: 'INIT' });

      assert.strictEqual(messages.length, 1, 'Worker must post exactly 1 message');
      assert.strictEqual(messages[0].type, 'ERROR', 'Worker must post ERROR, not hang or post READY');
      if (messages[0].type === 'ERROR') {
        assert.match(
          messages[0].message,
          /magic word|compile/i,
          `Expected corrupt binary error message, got: ${messages[0].message}`
        );
      }
    });

    it('posts ERROR "engine init timed out" when init does not settle within timeout', async () => {
      const messages: RoutingWorkerOutgoingMessage[] = [];
      const handler = createRoutingWorkerHandler({
        postMessage: (msg) => messages.push(msg),
        initTimeoutMs: 50,
        loadWasm: () => new Promise(() => {}), // simulated hang that never settles
      });

      await handler({ type: 'INIT' });

      assert.strictEqual(messages.length, 1);
      assert.strictEqual(messages[0].type, 'ERROR');
      if (messages[0].type === 'ERROR') {
        assert.strictEqual(messages[0].message, 'engine init timed out');
      }
    });

    it('proves that instantiateDeriveeCore directly rejects instead of hanging on bad binary', async () => {
      let rejected = false;
      try {
        await instantiateDeriveeCore(DeriveeCoreModule, new Uint8Array([0x01, 0x02, 0x03, 0x04]));
      } catch (err: any) {
        rejected = true;
        assert.match(err.message, /magic word|compile/i);
      }
      assert.strictEqual(rejected, true, 'instantiateDeriveeCore must reject, never hang');
    });
  });

  describe('Bug 2: is_transfer mapping alignment with native TimetableStructs.hpp', () => {
    const fixtures = [
      { trip: 0xFFFFFFFF, route: 5, expected: true },
      { trip: 0, route: 0, expected: false },
      { trip: 7, route: 0xFFFF, expected: true },
      { trip: 7, route: 3, expected: false },
    ];

    it('matches native JourneySegment::is_transfer_leg() across all fixtures', () => {
      for (const { trip, route, expected } of fixtures) {
        const actual = isTransferLeg(trip, route);
        assert.strictEqual(
          actual,
          expected,
          `Failed for trip=${trip}, route=${route}: expected ${expected}, got ${actual}`
        );
      }
    });

    it('documents how the pre-fix worker logic would have failed on (trip=0, route=0)', () => {
      // Pre-fix formula: trip === 0 || trip === 0xFFFFFFFF || route === 0 || route === 0xFFFF
      const oldIsTransfer = (trip: number, route: number) =>
        trip === 0 || trip === 0xFFFFFFFF || route === 0 || route === 0xFFFF;

      // The pre-fix formula incorrectly returned true for (trip=0, route=0)
      assert.strictEqual(
        oldIsTransfer(0, 0),
        true,
        'Pre-fix formula mislabeled zero-id legs as transfers'
      );

      // The fixed formula correctly returns false
      assert.strictEqual(
        isTransferLeg(0, 0),
        false,
        'Aligned formula correctly labels zero-id legs as transit, matching native'
      );
    });

    it('matches exact native constants TRIP_TRANSFER and ROUTE_TRANSFER', () => {
      assert.strictEqual(TRIP_TRANSFER, 0xFFFFFFFF);
      assert.strictEqual(ROUTE_TRANSFER, 0xFFFF);
    });
  });

  describe('Wave M-S1: WASM findCandidateStops binary marshaling & FIND_STOPS handler', () => {
    function buildMockWasmWithCandidates(): { wasm: DeriveeWasmModule; getFreedPtr: () => number | null } {
      const heap = new Uint8Array(4096);
      const resPtr = 64;
      const stopsPtr = 128;
      let freedPtr: number | null = null;

      // CandidateStopResult: stops*(128), count(2)
      const resDv = new DataView(heap.buffer, resPtr, 8);
      resDv.setUint32(0, stopsPtr, true);
      resDv.setUint32(4, 2, true);

      // Item 0 (30B)
      const s0 = new DataView(heap.buffer, stopsPtr, 30);
      s0.setUint32(0, 42, true);
      s0.setFloat32(4, 315.5, true);
      s0.setUint32(8, 240, true);
      s0.setFloat32(12, 40.7173, true);
      s0.setFloat32(16, -73.9569, true);
      s0.setUint16(20, 1, true);
      s0.setFloat32(22, 0.35, true);
      s0.setFloat32(26, 23.5, true);

      // Item 1 (30B)
      const s1 = new DataView(heap.buffer, stopsPtr + 30, 30);
      s1.setUint32(0, 88, true);
      s1.setFloat32(4, 610, true);
      s1.setUint32(8, 480, true);
      s1.setFloat32(12, 40.7195, true);
      s1.setFloat32(16, -73.9502, true);
      s1.setUint16(20, 3, true);
      s1.setFloat32(22, 0.1, true);
      s1.setFloat32(26, 26.0, true);

      const wasm: DeriveeWasmModule = {
        HEAPU8: heap,
        HEAP32: new Int32Array(heap.buffer),
        HEAPF32: new Float32Array(heap.buffer),
        _allocate_aligned: () => 256,
        _engine_create: () => 1,
        _engine_destroy: () => {},
        _engine_load_timetable: () => 1,
        _engine_load_ultra: () => 1,
        _engine_load_walk_graph: () => 1,
        _engine_compute_journey: () => 0,
        _engine_free_result: () => {},
        _engine_find_candidate_stops: () => resPtr,
        _engine_free_candidate_stops: (ptr: number) => {
          freedPtr = ptr;
        },
        _malloc: () => 512,
        _free: () => {},
      };

      return { wasm, getFreedPtr: () => freedPtr };
    }

    it('decodes 30-byte packed CandidateStop structs and frees native memory', () => {
      const { wasm, getFreedPtr } = buildMockWasmWithCandidates();
      const candidates = findCandidateStops(wasm, 1, 40.72, -73.95, 1000, 0, 5);

      assert.strictEqual(candidates.length, 2);
      assert.strictEqual(candidates[0].stop_id, 42);
      assert.ok(Math.abs(candidates[0].distance_meters - 315.5) < 0.01);
      assert.strictEqual(candidates[0].walk_duration_sec, 240);
      assert.ok(Math.abs(candidates[0].latitude - 40.7173) < 0.001);
      assert.ok(Math.abs(candidates[0].longitude - -73.9569) < 0.001);
      assert.strictEqual(candidates[0].flags, 1);
      assert.strictEqual(candidates[1].stop_id, 88);
      assert.strictEqual(getFreedPtr(), 64);
    });

    it('posts STOPS_RESULT for FIND_STOPS messages after INIT', async () => {
      const { wasm } = buildMockWasmWithCandidates();
      const messages: RoutingWorkerOutgoingMessage[] = [];
      const handler = createRoutingWorkerHandler({
        postMessage: (m) => messages.push(m),
        loadWasm: async () => wasm,
        hydrateBinaries: async () => {},
      });

      await handler({ type: 'INIT', city: 'nyc' });
      await handler({
        type: 'FIND_STOPS',
        lat: 40.72,
        lon: -73.95,
        maxRadiusMeters: 900,
        maxResults: 4,
        queryId: 'find-1',
      });

      const stopsMsg = messages.find((m) => m.type === 'STOPS_RESULT');
      assert.ok(stopsMsg && stopsMsg.type === 'STOPS_RESULT');
      assert.strictEqual(stopsMsg.queryId, 'find-1');
      assert.strictEqual(stopsMsg.stops.length, 2);
      assert.strictEqual(stopsMsg.stops[0].stop_id, 42);
    });
  });
});
