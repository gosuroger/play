import { stringifySemicolonCsv } from './csv';
import {
  emptySettings,
  parseNumbers,
  parsePayments,
  parseRules,
  parseSettings,
  serializeSettings,
} from './schema';
import { CSV_HEADERS, type ApplicationSettings, type BillingRule, type Payment, type PhoneNumber } from '../models';

export type DirectoryHandleLike = FileSystemDirectoryHandle;

export interface WorkspaceData {
  root: DirectoryHandleLike;
  dataDir: DirectoryHandleLike;
  settings: ApplicationSettings;
  numbers: PhoneNumber[];
  payments: Payment[];
  rules: BillingRule[];
}

const REQUIRED_FILES = ['settings.json', 'numbers.csv', 'payments.csv', 'billing_rules.csv'];
const PRIVATE_DIRS = ['history', 'logs', 'backups'];

export async function chooseWorkspace(): Promise<WorkspaceData> {
  if (!('showDirectoryPicker' in window)) {
    throw new Error('Wybór folderu jest obsługiwany w przeglądarkach Chrome i Edge.');
  }
  const root = await window.showDirectoryPicker({ mode: 'readwrite' });
  return openWorkspace(root);
}

export async function openWorkspace(root: DirectoryHandleLike): Promise<WorkspaceData> {
  let createdData = false;
  let dataDir: DirectoryHandleLike;
  try {
    dataDir = await root.getDirectoryHandle('data');
  } catch {
    dataDir = await root.getDirectoryHandle('data', { create: true });
    createdData = true;
  }

  const existing = new Set<string>();
  for await (const [name] of dataDir.entries()) existing.add(name);
  const dataWasEmpty = existing.size === 0;
  for (const dirName of PRIVATE_DIRS) {
    await dataDir.getDirectoryHandle(dirName, { create: true });
  }

  const initialize = createdData || dataWasEmpty;
  const missing = REQUIRED_FILES.filter((name) => !existing.has(name));
  if (missing.length && !initialize) {
    throw new Error(`Brak wymaganych plików: ${missing.join(', ')}. Nie utworzyłem pustych plików, aby chronić dane.`);
  }

  if (initialize) {
    await writeNewFile(dataDir, 'settings.json', serializeSettings(emptySettings()));
    await writeNewFile(dataDir, 'numbers.csv', `${CSV_HEADERS.numbers}\r\n`);
    await writeNewFile(dataDir, 'payments.csv', `${CSV_HEADERS.payments}\r\n`);
    await writeNewFile(dataDir, 'billing_rules.csv', `${CSV_HEADERS.rules}\r\n`);
  }

  const [settingsText, numbersText, paymentsText, rulesText] = await Promise.all([
    readText(dataDir, 'settings.json'),
    readText(dataDir, 'numbers.csv'),
    readText(dataDir, 'payments.csv'),
    readText(dataDir, 'billing_rules.csv'),
  ]);
  return {
    root,
    dataDir,
    settings: parseSettings(settingsText),
    numbers: parseNumbers(numbersText),
    payments: parsePayments(paymentsText),
    rules: parseRules(rulesText),
  };
}

export async function saveSettings(workspace: WorkspaceData, settings: ApplicationSettings): Promise<void> {
  const text = serializeSettings(settings);
  await backupFile(workspace.dataDir, 'settings.json');
  await writeFile(workspace.dataDir, 'settings.json', text);
  workspace.settings = settings;
}

export async function saveNumbers(workspace: WorkspaceData, numbers: PhoneNumber[]): Promise<void> {
  const text = stringifySemicolonCsv(numbers.map((number) => ({
    phone_number: number.phoneNumber,
    name: number.name,
    email: number.email,
    opening_balance: formatCents(number.openingBalanceCents),
    opening_balance_date: number.openingBalanceDate,
    enabled: number.enabled,
  })));
  const content = text ? `${text}\r\n` : `${CSV_HEADERS.numbers}\r\n`;
  parseNumbers(content);
  await backupFile(workspace.dataDir, 'numbers.csv');
  await writeFile(workspace.dataDir, 'numbers.csv', content);
  workspace.numbers = numbers;
}

export async function savePayments(workspace: WorkspaceData, payments: Payment[]): Promise<void> {
  const text = stringifySemicolonCsv(payments.map((payment) => ({
    id: payment.id,
    payment_datetime: payment.paymentDatetime,
    phone_number: payment.phoneNumber,
    amount: formatCents(payment.amountCents),
    created_at: payment.createdAt,
  })));
  const content = text ? `${text}\r\n` : `${CSV_HEADERS.payments}\r\n`;
  parsePayments(content);
  await backupFile(workspace.dataDir, 'payments.csv');
  await writeFile(workspace.dataDir, 'payments.csv', content);
  workspace.payments = payments;
}

export async function saveRules(workspace: WorkspaceData, rules: BillingRule[]): Promise<void> {
  const text = stringifySemicolonCsv(rules.map((rule) => ({
    service: rule.service,
    original_amount: formatCents(rule.originalAmountCents),
    target_amount: formatCents(rule.targetAmountCents),
    valid_from: rule.validFrom,
    valid_to: rule.validTo ?? '',
    phone_number: rule.phoneNumber ?? '',
  })));
  const content = text ? `${text}\r\n` : `${CSV_HEADERS.rules}\r\n`;
  parseRules(content);
  await backupFile(workspace.dataDir, 'billing_rules.csv');
  await writeFile(workspace.dataDir, 'billing_rules.csv', content);
  workspace.rules = rules;
}

export async function readText(directory: DirectoryHandleLike, name: string): Promise<string> {
  return (await (await directory.getFileHandle(name)).getFile()).text();
}

export async function writeFile(directory: DirectoryHandleLike, name: string, content: string): Promise<void> {
  const handle = await directory.getFileHandle(name, { create: true });
  const writer = await handle.createWritable();
  await writer.write(content);
  await writer.close();
}

async function writeNewFile(directory: DirectoryHandleLike, name: string, content: string): Promise<void> {
  try {
    await directory.getFileHandle(name);
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
    await writeFile(directory, name, content);
    return;
  }
  throw new Error(`Plik ${name} już istnieje; przerwano inicjalizację bez nadpisywania danych.`);
}

async function backupFile(directory: DirectoryHandleLike, name: string): Promise<void> {
  const backups = await directory.getDirectoryHandle('backups', { create: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(backups, `${timestamp}_${name}.bak`, await readText(directory, name));
}

function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)},${String(absolute % 100).padStart(2, '0')}`;
}
