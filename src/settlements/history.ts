import type { WorkspaceData } from '../filesystem/workspace';
import { readText, writeFile } from '../filesystem/workspace';
import type { RecipientMessage } from './messages';
import { z } from 'zod';

export type DeliveryStatus =
  | 'PENDING'
  | 'SENDING'
  | 'SENT'
  | 'TEMPORARY_ERROR'
  | 'PERMANENT_ERROR'
  | 'UNKNOWN'
  | 'CANCELLED';

export interface SettlementRecipient extends RecipientMessage {
  status: DeliveryStatus;
  attempts: number;
  sentAt?: string;
  gmailMessageId?: string;
  error?: string;
}

export interface SettlementSnapshot {
  id: string;
  createdAt: string;
  schemaVersion: number;
  recipients: SettlementRecipient[];
  includedInvoiceIds: string[];
  includedPaymentIds: string[];
}

const recipientSchema = z.object({
  phoneNumber: z.string().regex(/^\d{9}$/),
  email: z.string(),
  subject: z.string(),
  text: z.string(),
  html: z.string(),
  previousBalanceCents: z.number().int(),
  finalBalanceCents: z.number().int(),
  openingBalanceCents: z.number().int().optional(),
  itemAmounts: z.record(z.string(), z.number().int()),
  paymentAmounts: z.record(z.string(), z.number().int()),
  status: z.enum(['PENDING', 'SENDING', 'SENT', 'TEMPORARY_ERROR', 'PERMANENT_ERROR', 'UNKNOWN', 'CANCELLED']),
  attempts: z.number().int().nonnegative(),
  sentAt: z.string().optional(),
  gmailMessageId: z.string().optional(),
  error: z.string().optional(),
});
const snapshotSchema = z.object({
  id: z.string().uuid(),
  createdAt: z.string(),
  schemaVersion: z.number().int().positive(),
  recipients: z.array(recipientSchema),
  includedInvoiceIds: z.array(z.string()),
  includedPaymentIds: z.array(z.string()),
});

export async function listSettlements(workspace: WorkspaceData): Promise<SettlementSnapshot[]> {
  const history = await workspace.dataDir.getDirectoryHandle('history', { create: true });
  const snapshots: SettlementSnapshot[] = [];
  for await (const [name, handle] of history.entries()) {
    if (!name.endsWith('.json') || !('getFile' in handle)) continue;
    try {
      const parsed: unknown = JSON.parse(await readText(history, name));
      if (isSnapshot(parsed)) {
        let changed = false;
        for (const recipient of parsed.recipients) {
          if (recipient.status === 'SENDING') {
            recipient.status = 'UNKNOWN';
            recipient.error = 'Aplikacja została zamknięta podczas wysyłki. Sprawdź folder Wysłane Gmaila przed ponowieniem.';
            changed = true;
          }
        }
        if (changed) {
          await writeFile(history, name, `${JSON.stringify(parsed, null, 2)}\n`);
          const verified: unknown = JSON.parse(await readText(history, name));
          if (!isSnapshot(verified)) throw new Error('Zaktualizowana historia nie przeszła walidacji.');
        }
        snapshots.push(parsed);
      } else throw new Error('Nieprawidłowa struktura migawki rozliczenia.');
    } catch (error) {
      throw new Error(`Nie można odczytać historii rozliczeń (${name}): ${messageOf(error)}`);
    }
  }
  return snapshots.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function saveSettlement(
  workspace: WorkspaceData,
  snapshot: SettlementSnapshot,
  create: boolean,
): Promise<void> {
  const history = await workspace.dataDir.getDirectoryHandle('history', { create: true });
  const filename = settlementFilename(snapshot);
  const content = `${JSON.stringify(snapshot, null, 2)}\n`;
  if (create) {
    try {
      await history.getFileHandle(filename);
      throw new Error(`Plik historii ${filename} już istnieje.`);
    } catch (error) {
      if (error instanceof Error && error.message.includes('już istnieje')) throw error;
    }
  }
  await writeFile(history, filename, content);
  const saved = JSON.parse(await readText(history, filename)) as unknown;
  if (!isSnapshot(saved) || saved.id !== snapshot.id) {
    throw new Error('Zapisana migawka rozliczenia nie przeszła weryfikacji odczytu.');
  }
}

export async function updateSettlement(
  workspace: WorkspaceData,
  filename: string,
  snapshot: SettlementSnapshot,
): Promise<void> {
  const history = await workspace.dataDir.getDirectoryHandle('history');
  await writeFile(history, filename, `${JSON.stringify(snapshot, null, 2)}\n`);
  const verified: unknown = JSON.parse(await readText(history, filename));
  if (!isSnapshot(verified) || verified.id !== snapshot.id) {
    throw new Error('Aktualizacja statusu migawki nie przeszła weryfikacji odczytu.');
  }
}

export function settlementFilename(snapshot: SettlementSnapshot): string {
  const date = snapshot.createdAt.slice(0, 10);
  const time = snapshot.createdAt.slice(11, 19).replaceAll(':', '');
  return `${date}_${time}_${snapshot.id}.json`;
}

function isSnapshot(value: unknown): value is SettlementSnapshot {
  return snapshotSchema.safeParse(value).success;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
