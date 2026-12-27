/**
 * KicadCanvas server-shape caches (GetPadShapeAsPolygon / GetTextAsShapes) are per store, not
 * per host: a second mount of the same store (React StrictMode's double mount, switching back
 * to the board tab) must not ask KiCad for every pad polygon again, and results still in flight
 * land on the host that is showing the store now.
 */
import { describe, expect, test } from 'bun:test';
import type { ItemStore, StoreDiff, StoredItem } from '@/contracts';
import { PadPolygonCache, TextShapeCache, boardCachesFor, BoardShapeOwners, createKicadCanvasFactory } from '@/services/kicad/KicadCanvas';
import { BoardCanvasHost, KICAD_DEFAULT_THEME } from '@fp-pcb/renderer';
import type { KicadDocumentService } from '@/services/kicad/KicadDocumentService';

/** Just what the caches read (`all()`); passed as an ItemStore where the factory wants one. */
class FakeStore {
  readonly kind = 'board' as const;
  revision = 0;
  replace(items: StoredItem[]): void { this.items = new Map(items.map((it) => [it.id, it])); this.revision++; }
  private items = new Map<string, StoredItem>();
  constructor(items: StoredItem[]) {
    for (const it of items) this.items.set(it.id, it);
  }
  all(): Iterable<StoredItem> {
    return this.items.values();
  }
  byType(type: string): Iterable<StoredItem> {
    return [...this.items.values()].filter((i) => i.type === type);
  }
  get(id: string): StoredItem | undefined {
    return this.items.get(id);
  }
  subscribe(_cb: (diff: StoreDiff) => void): () => void {
    return () => {};
  }
  asStore(): ItemStore {
    return this as unknown as ItemStore;
  }
}

const pad = (id: string, x = 0): StoredItem =>
  ({ id, type: 'KOT_PCB_PAD', layer: 'BL_F_Cu', proto: { $typeName: 'kiapi.board.types.Pad', id: { value: id }, position: { xNm: BigInt(x), yNm: 0n } }, item: null }) as unknown as StoredItem;

/** A document service that answers pad polygons after `release()` and counts the requests. */
function fakeDocs() {
  const calls: Array<{ ids: string[]; layer: number }> = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const docs = {
    copperLayers: ['BL_F_Cu', 'BL_B_Cu'],
    boardDoc: {
      async padShapesAsPolygons(ids: string[], layer: number) {
        calls.push({ ids: [...ids], layer });
        await gate;
        return new Map(ids.map((id) => [id, { outline: { nodes: [] }, holes: [] }]));
      },
    },
    kicad: {
      async textAsShapes(reqs: unknown[]) {
        return reqs.map(() => ({ shapes: { shapes: [] } }));
      },
    },
  } as unknown as KicadDocumentService;
  return { docs, calls, release: () => release() };
}

describe('KicadCanvas shape caches', () => {
  test('boardCachesFor hands the same caches to every host of one store', () => {
    const { docs } = fakeDocs();
    const store = new FakeStore([pad('p1')]);
    const a = boardCachesFor(store.asStore(), docs);
    const b = boardCachesFor(store.asStore(), docs);
    expect(b.pads).toBe(a.pads);
    expect(b.texts).toBe(a.texts);
    expect(boardCachesFor(new FakeStore([]).asStore(), docs).pads).not.toBe(a.pads);
    expect(a.pads).toBeInstanceOf(PadPolygonCache);
    expect(a.texts).toBeInstanceOf(TextShapeCache);
  });

  test('a second request for the same pads sends nothing, even while the first is in flight, and onReady goes to the current host', async () => {
    const { docs, calls, release } = fakeDocs();
    const store = new FakeStore([pad('p1'), pad('p2', 1_000_000)]);
    const { pads } = boardCachesFor(store.asStore(), docs);
    const ready: string[] = [];
    pads.onReady = () => ready.push('host-1');
    const first = pads.request(store.all(), docs.copperLayers);
    // the "remount": a new host takes over the store before KiCad has answered
    pads.onReady = () => ready.push('host-2');
    const second = pads.request(store.all(), docs.copperLayers);
    release();
    // 2 pads x 2 copper layers arrive once in total, whichever call carried which layer
    expect((await first) + (await second)).toBe(4);
    const asked = calls.map((c) => `${c.layer}:${c.ids.join(',')}`).sort();
    expect(asked).toEqual(['34:p1,p2', '3:p1,p2']); // F.Cu = 3, B.Cu = 34: one request per layer, never repeated
    expect(new Set(ready)).toEqual(new Set(['host-2'])); // the polygons reached the host that shows the store now
    expect(pads.get('p1', 'BL_F_Cu')).toBeDefined();
    expect(pads.get('p2', 'BL_B_Cu')).toBeDefined();
    expect(pads.size).toBe(4);
  });

  test('invalidate re-fetches only the pads named', async () => {
    const { docs, calls, release } = fakeDocs();
    release();
    const store = new FakeStore([pad('p1'), pad('p2')]);
    const pads = new PadPolygonCache(docs, () => {});
    await pads.request(store.all(), ['BL_F_Cu']);
    pads.invalidate(['p2']);
    await pads.request(store.all(), ['BL_F_Cu']);
    expect(calls.map((c) => c.ids)).toEqual([['p1', 'p2'], ['p2']]);
  });

  test('a failed request is forgotten so the next mount retries it', async () => {
    const calls: string[][] = [];
    let fail = true;
    const docs = {
      boardDoc: {
        async padShapesAsPolygons(ids: string[]) {
          calls.push([...ids]);
          if (fail) throw new Error('AS_BUSY');
          return new Map(ids.map((id) => [id, { outline: { nodes: [] }, holes: [] }]));
        },
      },
    } as unknown as KicadDocumentService;
    const warnings: string[] = [];
    const pads = new PadPolygonCache(docs, (m, level) => level === 'warn' && warnings.push(m));
    const store = new FakeStore([pad('p1')]);
    expect(await pads.request(store.all(), ['BL_F_Cu'])).toBe(0);
    expect(warnings[0]).toMatch(/GetPadShapeAsPolygon\(BL_F_Cu\) failed: AS_BUSY/);
    fail = false;
    expect(await pads.request(store.all(), ['BL_F_Cu'])).toBe(1);
    expect(calls).toEqual([['p1'], ['p1']]);
  });
});

test('pad arrivals report exact distinct changed pad ids, not missing polygons', async () => {
  const docs = { boardDoc: { async padShapesAsPolygons(ids: string[]) {
    return new Map(ids.filter(id => id !== 'missing').map(id => [id, { outline: { nodes: [] }, holes: [] }]));
  } } } as unknown as KicadDocumentService;
  const pads = new PadPolygonCache(docs, () => {});
  const updates: Array<[number, string[]]> = [];
  pads.onReady = (count, ids) => updates.push([count, ids]);
  expect(await pads.request([pad('p1'), pad('p2'), pad('missing')], ['BL_F_Cu', 'BL_B_Cu'])).toBe(4);
  expect(updates).toEqual([[4, ['p1', 'p2']]]);
});

test('reverse shape owner lookup covers direct pads, nested footprint fields/text/pads and table cells; revision changes remove stale owners', () => {
  const footprint = (id: string, child: string): StoredItem => ({
    id, type: 'KOT_PCB_FOOTPRINT', proto: {
      referenceField: { text: { id: { value: 'ref' }, text: { text: 'R1' } } },
      definition: { items: [
        { $typeName: 'kiapi.board.types.Pad', id: { value: child } },
        { $typeName: 'kiapi.board.types.BoardText', id: { value: 'nested-text' }, text: { text: 'abc' } },
      ] }
    }
  });
  const table = { id: 'table', type: 'KOT_PCB_TABLE', proto: { cells: [{ textBox: { id: { value: 'cell' }, textbox: { text: 'x' } } }] } };
  const field = { id: 'field', type: 'KOT_PCB_FIELD', proto: { text: { id: { value: 'field-text' }, text: { text: 'x' } } } };
  const store = new FakeStore([pad('direct'), footprint('fp', 'nested-pad'), table, field]);
  const owners = new BoardShapeOwners(store.asStore());
  expect(owners.resolve(['nested-pad', 'ref', 'nested-text', 'direct', 'cell', 'field-text', 'missing', 'nested-pad']).sort()).toEqual(['direct','field','fp','table']);
  store.replace([footprint('newfp', 'new-pad')]);
  expect(owners.resolve(['nested-pad', 'new-pad', 'cell', 'ref']).sort()).toEqual(['newfp']);
});

test('large owner batches dedupe before drain and stop on unmount or different store', async () => {
  // Exercise the real factory callbacks with a canvas lifecycle stub; the browser benchmark
  // separately exercises the real GPU canvas. No fake timer or renderer work needed here.
  const proto = BoardCanvasHost.prototype;
  const oldMount = proto.mount, oldUnmount = proto.unmount;
  const setStore = (host: BoardCanvasHost, store: ItemStore | undefined) => {
    (host as unknown as { store: ItemStore | undefined }).store = store;
  };
  proto.mount = function (_el, s) { setStore(this, s as ItemStore); };
  proto.unmount = function () { setStore(this, undefined); };
  try {
    const docs = { copperLayers: ['BL_F_Cu'] } as unknown as KicadDocumentService;
    const store = new FakeStore(Array.from({length: 300}, (_, i) => pad(`p${i}`))).asStore();
    const factory = createKicadCanvasFactory({ docs, theme: () => KICAD_DEFAULT_THEME });
    const host = factory('footprint', 'one', store) as BoardCanvasHost;
    const rebuilt: string[][] = [];
    host.rebuildItems = (ids) => { rebuilt.push(ids); };
    host.mount({querySelector: () => null} as unknown as HTMLElement, store, KICAD_DEFAULT_THEME);
    const keys = Array.from({length: 300}, (_, i) => `p${i}`);
    const { pads } = boardCachesFor(store, docs);
    pads.onReady(300, keys);
    pads.onReady(300, keys);
    for (let i = 0; i < 100 && rebuilt.flat().length < keys.length; i++) await Bun.sleep(5);
    expect(rebuilt.map(batch => batch.length)).toEqual([128,128,44]);
    expect(rebuilt.flat()).toEqual(keys);
    pads.onReady(300, keys);
    host.unmount();
    await Bun.sleep(20);
    expect(rebuilt.flat().length).toBe(300);

    const next = factory('footprint', 'next', store) as BoardCanvasHost;
    next.rebuildItems = (ids) => { rebuilt.push(ids); };
    next.mount({querySelector: () => null} as unknown as HTMLElement, store, KICAD_DEFAULT_THEME);
    pads.onReady(300, keys);
    setStore(next, new FakeStore([pad('other')]).asStore());
    await Bun.sleep(20);
    expect(rebuilt.flat().length).toBe(300);
    next.unmount();
  } finally {
    proto.mount = oldMount;
    proto.unmount = oldUnmount;
  }
});
