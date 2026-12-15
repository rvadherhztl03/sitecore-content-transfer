// @vitest-environment node
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { LEGACY_SLICE, buildPackage, readPackage, type ChunkData, type PackageItem } from '@/lib/package';

const CHUNKS: ChunkData[] = [
  { chunkSet: 0, index: 0, isMedia: false, data: new Blob(['aa']) },
  { chunkSet: 0, index: 1, isMedia: true, data: new Blob(['bbb']) },
];
const ITEMS: PackageItem[] = [{ path: '/a', id: '{A}', scope: 'SingleItem', mergeStrategy: 'KeepExistingItem' }];
const LEGACY_META = [{ ItemPath: '/a', ItemId: '{A}', Scope: 'SingleItem', MergeStrategy: 'KeepExistingItem' }];

async function zipOf(files: Record<string, string | Uint8Array>, name: string) {
  const zip = new JSZip();
  for (const [k, v] of Object.entries(files)) zip.file(k, v);
  return new File([await zip.generateAsync({ type: 'uint8array' })], name);
}

const SHA_AA = '961b6dd3ede3cb8ecbaacbd68de040cd78eb2ed5889130cceb4c49268ea4d506';
const SHA_BBB = '3e744b9dc39389baf0c5a0660589b8402f3dbb49b89b3e75f2c9355852a3c677';

// The built package with its package.raif (or chunk map) swapped for other text.
async function rewritten(name: string, edit: (text: string) => string) {
  const zip = await JSZip.loadAsync(await (await buildPackage(CHUNKS, ITEMS)).arrayBuffer());
  zip.file(name, edit(await zip.file(name)!.async('text')));
  return new File([await zip.generateAsync({ type: 'uint8array' })], 'p.zip');
}

const texts = (chunks: { data: Blob }[]) => Promise.all(chunks.map((c) => c.data.text()));

describe('package', () => {
  it('buildPackage writes legacy metadata, raif and chunk map', async () => {
    const zip = await JSZip.loadAsync(await (await buildPackage(CHUNKS, ITEMS)).arrayBuffer());
    expect(JSON.parse(await zip.file('package-metadata.json')!.async('text'))).toEqual(LEGACY_META);
    expect(await zip.file('package.raif')!.async('text')).toBe('aabbb');
    expect(JSON.parse(await zip.file('package-chunks.json')!.async('text'))).toEqual([
      { chunkSet: 0, index: 0, isMedia: false, offset: 0, length: 2, sha256: SHA_AA },
      { chunkSet: 0, index: 1, isMedia: true, offset: 2, length: 3, sha256: SHA_BBB },
    ]);
  });

  it('readPackage round-trips a new package', async () => {
    const { items, parts } = await readPackage(new File([await buildPackage(CHUNKS, ITEMS)], 'p.zip'));
    expect(items).toEqual(ITEMS);
    expect(parts).toHaveLength(1);
    expect(await texts(parts[0].chunks)).toEqual(['aa', 'bbb']);
    expect(parts[0].chunks.map((c) => c.isMedia)).toEqual([false, true]);
    expect(parts[0].itemCount).toBeUndefined();
  });

  it('records each chunk\'s item count, and readPackage totals a part only when every chunk of it has one', async () => {
    const chunks: ChunkData[] = [
      { ...CHUNKS[0], itemCount: 4 },
      { ...CHUNKS[1], itemCount: 6 },
      { chunkSet: 1, index: 0, isMedia: false, data: new Blob(['c']), itemCount: 0 },
      { chunkSet: 2, index: 0, isMedia: false, data: new Blob(['d']), itemCount: 5 },
      { chunkSet: 2, index: 1, isMedia: false, data: new Blob(['e']) },
    ];
    const pkg = await buildPackage(chunks, ITEMS);
    const zip = await JSZip.loadAsync(await pkg.arrayBuffer());
    const map: { itemCount?: number }[] = JSON.parse(await zip.file('package-chunks.json')!.async('text'));
    expect(map.map((e) => e.itemCount)).toEqual([4, 6, 0, 5, undefined]);
    const { parts } = await readPackage(new File([pkg], 'p.zip'));
    expect(parts.map((p) => p.itemCount)).toEqual([10, 0, undefined]);
  });

  it('readPackage rejects a chunk that doesn\'t match its checksum, naming it', async () => {
    const file = await rewritten('package.raif', () => 'aaxbb');
    await expect(readPackage(file)).rejects.toThrow(
      "The package is damaged: chunk 2 doesn't match its checksum. Nothing was written.",
    );
  });

  it('readPackage accepts a chunk map without checksums (older packages)', async () => {
    const file = await rewritten('package-chunks.json', (text) =>
      JSON.stringify(JSON.parse(text).map(({ sha256: _, ...e }: { sha256: string }) => e)),
    );
    const { parts } = await readPackage(file);
    expect(await texts(parts[0].chunks)).toEqual(['aa', 'bbb']);
  });

  it('readPackage splits chunk sets into parts', async () => {
    const chunks = [...CHUNKS, { chunkSet: 1, index: 0, isMedia: false, data: new Blob(['c']) }];
    const { parts } = await readPackage(new File([await buildPackage(chunks, ITEMS)], 'p.zip'));
    expect(parts).toHaveLength(2);
    expect(await texts(parts[0].chunks)).toEqual(['aa', 'bbb']);
    expect(await texts(parts[1].chunks)).toEqual(['c']);
  });

  it('readPackage reads a legacy zip in 1 MB slices', async () => {
    const file = await zipOf(
      { 'package-metadata.json': JSON.stringify(LEGACY_META), 'package.raif': new Uint8Array(2.5 * LEGACY_SLICE) },
      'old.zip',
    );
    const { items, parts } = await readPackage(file);
    expect(items).toEqual(ITEMS);
    expect(parts).toHaveLength(1);
    expect(parts[0].chunks.map((c) => c.data.size)).toEqual([1048576, 1048576, 524288]);
    expect(parts[0].chunks.every((c) => c.isMedia === false)).toBe(true);
    expect(parts[0].itemCount).toBeUndefined();
  });

  it('readPackage slices a .raif without reading it', async () => {
    class Unreadable extends Blob {
      name = 'x.raif';
      arrayBuffer(): Promise<ArrayBuffer> {
        throw new Error('read the whole file');
      }
      text(): Promise<string> {
        throw new Error('read the whole file');
      }
    }
    const { items, parts } = await readPackage(new Unreadable([new Uint8Array(1.5 * LEGACY_SLICE)]));
    expect(items).toEqual([]);
    expect(parts).toHaveLength(1);
    expect(parts[0].chunks.map((c) => c.data.size)).toEqual([1048576, 524288]);
    expect(parts[0].itemCount).toBeUndefined();
  });

  it('readPackage rejects a zip without package.raif', async () => {
    const file = await zipOf({ 'package-metadata.json': JSON.stringify(LEGACY_META) }, 'p.zip');
    await expect(readPackage(file)).rejects.toThrow('This package has no package.raif.');
  });

  it('readPackage rejects an empty .raif', async () => {
    await expect(readPackage(new File([], 'e.raif'))).rejects.toThrow('This package is empty.');
  });

  it('readPackage rejects a zip with an empty chunk map', async () => {
    const file = new File([await buildPackage([], ITEMS)], 'p.zip');
    await expect(readPackage(file)).rejects.toThrow('This package is empty.');
  });

  it('readPackage rejects other file types', async () => {
    await expect(readPackage(new File(['x'], 'q.txt'))).rejects.toThrow('Choose a .zip or .raif package.');
  });
});
