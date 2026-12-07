// Stub of the language-copy engine, so the UI compiles; replaced by the real file at merge.
import type { Env, SdkClient } from '@/lib/sdk';
import type { DataTree, RunCallbacks } from '@/lib/transfer';

const todo = (): never => {
  throw new Error('not implemented');
};

export type LanguageApi = { itemLanguageArg: boolean; itemVersionField: boolean; addVersion: { name: string; inputs: string[] } | null; updateInputs: string[]; itemFieldFields: string[] };
export async function probeLanguageApi(_client: SdkClient, _env: Env): Promise<LanguageApi> {
  return todo();
}
export function missingSupport(_api: LanguageApi): string[] {
  return todo();
}
export const LANGUAGE_LIMIT = 5000;
export type SourceItem = { itemId: string; path: string; hasVersion: boolean };
export async function sourceItems(_client: SdkClient, _source: Env, _trees: DataTree[], _language: string, _signal?: AbortSignal): Promise<{ items: SourceItem[]; truncated: boolean }> {
  return todo();
}
export type LanguageRow = { itemId: string; path: string; action: 'add' | 'update' | 'skip'; reason?: 'noSourceVersion' | 'notOnTarget' | 'otherItem' };
export async function planTarget(_client: SdkClient, _target: Env, _items: SourceItem[], _language: string): Promise<LanguageRow[]> {
  return todo();
}
export type FieldInfo = { name: string; value: string; shared: boolean; blob: boolean; standard: boolean };
export type FieldWrite = { name: string; value: string } | { name: string; reset: true };
export function fieldsToWrite(_fields: FieldInfo[]): FieldWrite[] {
  return todo();
}
export async function readLanguage(_client: SdkClient, _env: Env, _itemIds: string[], _language: string, _api?: LanguageApi): Promise<Map<string, FieldInfo[]>> {
  return todo();
}
export function languageSteps(_source: Env, _targets: Env[], _language: string, _publish: boolean, _backups: Env[]): { labels: string[]; writeAt: number[] } {
  return todo();
}
export type LanguageResult = { target: Env; added: string[]; updated: string[]; skipped: LanguageRow[]; failed: { itemId: string; path: string; error: string }[] };
export async function runLanguageCopy(
  _client: SdkClient,
  _opts: { source: Env; targets: { env: Env; backup?: DataTree[]; only?: string[] }[]; trees: DataTree[]; language: string; languageLabel?: string; publish?: boolean },
  _cb: RunCallbacks,
  _signal?: AbortSignal,
): Promise<{ ok: boolean; results: LanguageResult[] }> {
  return todo();
}
