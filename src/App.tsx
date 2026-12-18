import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { applyBillingRules, calculateBalances } from './billing/engine';
import { formatMoney, parseMoney } from './billing/money';
import { normalizePhone } from './billing/phone';
import { warsawDateTime } from './billing/datetime';
import { authorizeGmail, preloadGoogleIdentityServices, sendGmailMessage } from './gmail/client';
import type { Invoice, Payment, PhoneNumber } from './models';
import { createRecipientMessage } from './settlements/messages';
import type { SettlementRecipient, SettlementSnapshot } from './settlements/history';
import { listSettlements, saveSettlement, settlementFilename, updateSettlement } from './settlements/history';
import {
  chooseWorkspace,
  saveNumbers,
  savePayments,
  saveRules,
  saveSettings,
  type WorkspaceData,
} from './filesystem/workspace';

type View = 'Pulpit' | 'Faktury' | 'Użytkownicy' | 'Wpłaty' | 'Ustawienia' | 'Historia';
type ScannedInvoice = Invoice & { error?: string; duplicate?: boolean };

export default function App() {
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null);
  const [workspaceVersion, setWorkspaceVersion] = useState(0);
  const [invoices, setInvoices] = useState<ScannedInvoice[]>([]);
  const [settlements, setSettlements] = useState<SettlementSnapshot[]>([]);
  const [view, setView] = useState<View>('Pulpit');
  const [previewPhone, setPreviewPhone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    void preloadGoogleIdentityServices().catch((reason: unknown) => {
      setNotice(`Logowanie Google będzie dostępne po ponownym połączeniu z internetem: ${messageOf(reason)}`);
    });
  }, []);

  const balances = useMemo(() => workspace
    ? calculateBalances(
      workspace.numbers,
      invoices.filter((invoice) => !invoice.error && !invoice.duplicate),
      workspace.payments,
      workspace.settings.settlementStartDate,
    )
    : [], [workspace, invoices]);

  async function loadInvoices(data: WorkspaceData): Promise<ScannedInvoice[]> {
    const pdfs: Array<{ name: string; handle: FileSystemFileHandle }> = [];
    for await (const [name, handle] of data.root.entries()) {
      if (name.toLocaleLowerCase('pl-PL').endsWith('.pdf') && 'getFile' in handle) {
        pdfs.push({ name, handle: handle as FileSystemFileHandle });
      }
    }
    setProgress(`Odczyt faktur: 0/${pdfs.length}`);
    const found: ScannedInvoice[] = [];
    const parseInvoice = pdfs.length ? (await import('./pdf/parser')).parseInvoice : null;
    for (let index = 0; index < pdfs.length; index += 1) {
      const { name, handle } = pdfs[index];
      setProgress(`Odczyt faktur: ${index + 1}/${pdfs.length} — ${name}`);
      try {
        if (!parseInvoice) throw new Error('Parser PDF nie jest dostępny.');
        const parsed = await parseInvoice(await handle.getFile());
        if (data.settings.customerAccountNumber
          && parsed.customerAccountNumber !== data.settings.customerAccountNumber) {
          throw new Error('Numer konta klienta jest inny niż w ustawieniach.');
        }
        const knownPhones = new Set(data.numbers.map((number) => number.phoneNumber));
        const unknownPhone = parsed.sections.find((section) => !knownPhones.has(section.phoneNumber));
        if (unknownPhone) throw new Error(`Nieznany numer telefonu: ${unknownPhone.phoneNumber}.`);
        found.push(applyBillingRules(parsed, data.rules));
      } catch (reason) {
        found.push({
          invoiceNumber: name,
          issueDate: '',
          customerAccountNumber: '',
          grossTotalCents: 0,
          sections: [],
          sha256: '',
          sourceName: name,
          error: messageOf(reason),
        });
      }
    }
    const seen = new Map<string, ScannedInvoice>();
    for (const invoice of found) {
      if (invoice.error) continue;
      const previous = seen.get(invoice.invoiceNumber);
      if (!previous) seen.set(invoice.invoiceNumber, invoice);
      else if (previous.sha256 === invoice.sha256) invoice.duplicate = true;
      else {
        previous.error = 'Konflikt: ten sam numer faktury występuje w różnych dokumentach.';
        invoice.error = previous.error;
      }
    }
    setProgress('');
    return found;
  }

  async function openFolder() {
    setError('');
    setNotice('');
    setBusy(true);
    try {
      const data = await chooseWorkspace();
      const [foundInvoices, history] = await Promise.all([loadInvoices(data), listSettlements(data)]);
      setWorkspace(data);
      setWorkspaceVersion((version) => version + 1);
      setInvoices(foundInvoices);
      setSettlements(history);
      setPreviewPhone(null);
      setView('Pulpit');
      setNotice(`Folder „${data.root.name}” został załadowany. ${foundInvoices.length} dokumentów PDF sprawdzono lokalnie.`);
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === 'AbortError') return;
      setError(messageOf(reason));
    } finally {
      setBusy(false);
      setProgress('');
    }
  }

  async function saveSnapshot(snapshot: SettlementSnapshot, create: boolean) {
    if (!workspace) return;
    await saveSettlement(workspace, snapshot, create);
    setSettlements((current) => {
      const next = current.filter((entry) => entry.id !== snapshot.id);
      return [...next, snapshot].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    });
  }

  async function transmit(snapshot: SettlementSnapshot, retryOnly: boolean, targetPhone?: string) {
    if (!workspace) return;
    const filename = settlementFilename(snapshot);
    for (let index = 0; index < snapshot.recipients.length; index += 1) {
      const recipient = snapshot.recipients[index];
      if (targetPhone && recipient.phoneNumber !== targetPhone) continue;
      if (recipient.status === 'SENT' || recipient.status === 'UNKNOWN'
        || recipient.status === 'PERMANENT_ERROR' || recipient.status === 'CANCELLED') continue;
      if (retryOnly && recipient.status !== 'TEMPORARY_ERROR' && recipient.status !== 'PENDING') continue;
      recipient.status = 'SENDING';
      try {
        const id = await sendWithRetry(recipient, async () => {
          recipient.attempts += 1;
          recipient.status = 'SENDING';
          await updateSettlement(workspace, filename, snapshot);
          setSettlements((current) => current.map((entry) => entry.id === snapshot.id ? { ...snapshot } : entry));
        });
        recipient.status = 'SENT';
        recipient.sentAt = new Date().toISOString();
        recipient.gmailMessageId = id;
        delete recipient.error;
      } catch (reason) {
        if ((reason as Error & { preflight?: boolean }).preflight) throw reason;
        const status = (reason as Error & { status?: number }).status;
        recipient.status = status === undefined ? 'UNKNOWN'
          : status === 401 || status === 429 || status >= 500 ? 'TEMPORARY_ERROR' : 'PERMANENT_ERROR';
        recipient.error = messageOf(reason);
        await updateSettlement(workspace, filename, snapshot);
        setSettlements((current) => current.map((entry) => entry.id === snapshot.id ? { ...snapshot } : entry));
        if (status === 401 || recipient.status === 'UNKNOWN') break;
      }
      await updateSettlement(workspace, filename, snapshot);
      setSettlements((current) => current.map((entry) => entry.id === snapshot.id ? { ...snapshot } : entry));
    }
  }

  async function startSettlement() {
    if (!workspace || busy) return;
    setError('');
    setNotice('');
    const invalidInvoices = invoices.filter((invoice) => invoice.error);
    const enabled = workspace.numbers.filter((number) => number.enabled);
    if (invalidInvoices.length) {
      setError(`Wysyłka zablokowana: ${invalidInvoices.length} faktur wymaga wyjaśnienia.`);
      setView('Faktury');
      return;
    }
    if (!enabled.length || enabled.some((number) => !isValidEmail(number.email))) {
      setError('Uzupełnij prawidłowe adresy e-mail wszystkich aktywnych numerów.');
      setView('Użytkownicy');
      return;
    }
    if (workspace.numbers.some((number) => !number.name.trim())) {
      setError('Każdy numer musi mieć przypisaną czytelną nazwę.');
      setView('Użytkownicy');
      return;
    }
    if (settlements.some((settlement) => settlement.recipients.some((recipient) =>
      recipient.status === 'PENDING' || recipient.status === 'SENDING'
        || recipient.status === 'TEMPORARY_ERROR' || recipient.status === 'UNKNOWN',
    ))) {
      setError('Najpierw dokończ poprzednią wysyłkę lub wyjaśnij wiadomości wymagające weryfikacji w Historii.');
      setView('Historia');
      return;
    }
    setBusy(true);
    try {
      await authorizeGmail(workspace.settings.googleClientId);
      const previousByPhone = new Map<string, SettlementRecipient>();
      for (const settlement of settlements) {
        for (const recipient of settlement.recipients) {
          if (recipient.status === 'SENT') previousByPhone.set(recipient.phoneNumber, recipient);
        }
      }
      const recipients = enabled.map((number) => {
        const balance = balances.find((item) => item.phoneNumber === number.phoneNumber);
        if (!balance) throw new Error(`Brak obliczonego salda numeru ${number.phoneNumber}.`);
        return {
          ...createRecipientMessage(
            number,
            balance,
            invoices.filter((invoice) => !invoice.error && !invoice.duplicate),
            workspace.payments,
            workspace.settings,
            previousByPhone.get(number.phoneNumber),
          ),
          status: 'PENDING' as const,
          attempts: 0,
        };
      });
      const snapshot: SettlementSnapshot = {
        id: crypto.randomUUID(),
        createdAt: new Date().toISOString(),
        schemaVersion: 1,
        recipients,
        includedInvoiceIds: invoices.filter((invoice) => !invoice.error && !invoice.duplicate).map((invoice) => invoice.sha256),
        includedPaymentIds: workspace.payments.map((payment) => payment.id),
      };
      await saveSnapshot(snapshot, true);
      await transmit(snapshot, false);
      setNotice('Wysyłka została zakończona lub zatrzymana. Sprawdź statusy w historii rozliczeń.');
      setView('Historia');
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setBusy(false);
    }
  }

  async function retrySettlement(snapshot: SettlementSnapshot) {
    if (!workspace || busy) return;
    setBusy(true);
    setError('');
    try {
      await authorizeGmail(workspace.settings.googleClientId);
      await transmit(snapshot, true);
      setNotice('Ponowienie wysyłki zakończone. Wiadomości SENT nie były wysyłane ponownie.');
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setBusy(false);
    }
  }

  async function resolveUnknown(
    snapshot: SettlementSnapshot,
    phone: string,
    resolution: 'sent' | 'retry' | 'cancel',
  ) {
    if (!workspace || busy) return;
    const recipient = snapshot.recipients.find((entry) => entry.phoneNumber === phone);
    if (!recipient || recipient.status !== 'UNKNOWN') return;
    setBusy(true);
    setError('');
    try {
      if (resolution === 'retry') await authorizeGmail(workspace.settings.googleClientId);
      if (resolution === 'sent') {
        recipient.status = 'SENT';
        recipient.sentAt = new Date().toISOString();
        recipient.error = 'Oznaczono jako wysłane po ręcznej weryfikacji w Gmailu.';
      } else if (resolution === 'cancel') {
        recipient.status = 'CANCELLED';
        recipient.error = 'Administrator anulował ponowienie po ręcznej weryfikacji.';
      } else {
        recipient.status = 'PENDING';
        delete recipient.error;
      }
      const filename = settlementFilename(snapshot);
      await updateSettlement(workspace, filename, snapshot);
      setSettlements((current) => current.map((entry) => entry.id === snapshot.id ? { ...snapshot } : entry));
      if (resolution === 'retry') await transmit(snapshot, true, phone);
      setNotice(resolution === 'retry'
        ? 'Ponowienie użyło dokładnie tej samej, zapisanej treści wiadomości.'
        : 'Zapisano ręczną decyzję dla wiadomości.');
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setBusy(false);
    }
  }

  async function updateWorkspace(action: (current: WorkspaceData) => Promise<void>) {
    if (!workspace || busy) return;
    setBusy(true);
    setError('');
    try {
      await action(workspace);
      setWorkspace({ ...workspace });
      setNotice('Dane zapisano lokalnie.');
    } catch (reason) {
      setError(messageOf(reason));
    } finally {
      setBusy(false);
    }
  }

  if (!workspace) {
    return (
      <main className="welcome">
        <div className="welcome-card">
          <div className="brand-mark">PB</div>
          <p className="eyebrow">LOKALNE ROZLICZENIA</p>
          <h1>Play Billing Manager</h1>
          <p className="muted">Rozliczaj numery telefoniczne na podstawie faktur. Dane pozostają w wybranym folderze na Twoim urządzeniu.</p>
          <button className="primary large" onClick={openFolder} disabled={busy}>Wybierz folder roboczy</button>
          {progress && <p className="progress">{progress}</p>}
          {error && <p className="alert error">{error}</p>}
          <p className="privacy-note">Wymagana jest przeglądarka Chrome lub Edge. Faktury i pliki danych nie są wysyłane na serwer.</p>
        </div>
      </main>
    );
  }

  const invalidCount = invoices.filter((invoice) => invoice.error).length;
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark small">PB</span><span>Rozliczacz</span></div>
        <nav aria-label="Główna nawigacja">
          {(['Pulpit', 'Faktury', 'Użytkownicy', 'Wpłaty', 'Ustawienia', 'Historia'] as View[]).map((item) => (
            <button key={item} className={`nav-item ${view === item ? 'selected' : ''}`} onClick={() => setView(item)}>
              <span className="nav-dot" />{item}
              {item === 'Faktury' && invalidCount > 0 && <span className="nav-count">{invalidCount}</span>}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className="muted tiny">Folder roboczy</span>
          <strong title={workspace.root.name}>{workspace.root.name}</strong>
          <button className="text-button" onClick={openFolder} disabled={busy}>Zmień folder</button>
        </div>
      </aside>
      <main className="main-area">
        <header className="topbar">
          <div>
            <p className="eyebrow">PLAY BILLING MANAGER</p>
            <h1>{view}</h1>
          </div>
          <div className="topbar-meta"><span className="status-dot" />Przetwarzanie lokalne</div>
        </header>
        <section className="content">
          {progress && <p className="alert info">{progress}</p>}
          {notice && <p className="alert success">{notice}</p>}
          {error && <p className="alert error">{error}</p>}
          {view === 'Pulpit' && <Dashboard
            workspace={workspace} balances={balances} invoices={invoices}
            onSend={startSettlement} busy={busy} onSelectUser={() => setView('Użytkownicy')}
            onPreview={setPreviewPhone}
          />}
          {view === 'Faktury' && <InvoicesView invoices={invoices} />}
          {view === 'Użytkownicy' && <UsersView key={workspaceVersion} workspace={workspace} update={updateWorkspace} />}
          {view === 'Wpłaty' && <PaymentsView key={workspaceVersion} workspace={workspace} update={updateWorkspace} />}
          {view === 'Ustawienia' && <SettingsView key={workspaceVersion} workspace={workspace} update={updateWorkspace} />}
          {view === 'Historia' && <HistoryView
            settlements={settlements}
            onRetry={retrySettlement}
            onResolveUnknown={resolveUnknown}
            busy={busy}
          />}
        </section>
        <footer className="footer">Dane finansowe są przechowywane wyłącznie w folderze „{workspace.root.name}”.</footer>
      </main>
      {previewPhone && <PreviewDialog
        phone={previewPhone}
        workspace={workspace}
        invoices={invoices.filter((invoice) => !invoice.error && !invoice.duplicate)}
        balances={balances}
        settlements={settlements}
        onClose={() => setPreviewPhone(null)}
      />}
      {busy && <div className="busy-mask" role="status" aria-live="polite">
        <div><span className="spinner" />{progress || 'Zapisywanie danych…'}</div>
      </div>}
    </div>
  );
}

function Dashboard(props: {
  workspace: WorkspaceData;
  balances: ReturnType<typeof calculateBalances>;
  invoices: ScannedInvoice[];
  onSend: () => void;
  busy: boolean;
  onSelectUser: () => void;
  onPreview: (phone: string) => void;
}) {
  const valid = props.invoices.filter((invoice) => !invoice.error && !invoice.duplicate);
  const totalDue = props.balances.reduce((sum, item) => sum + Math.max(item.balanceCents, 0), 0);
  const totalOverpayment = props.balances.reduce((sum, item) => sum + Math.max(-item.balanceCents, 0), 0);
  return (
    <>
      {props.workspace.numbers.length === 0 && (
        <div className="empty-callout">
          <h2>Skonfiguruj pierwszy numer telefonu</h2>
          <p>Dodaj numery i dane rozliczeniowe. Możesz też zacząć od ustawień daty rozpoczęcia rozliczeń.</p>
          <button className="secondary" onClick={props.onSelectUser}>Przejdź do użytkowników</button>
        </div>
      )}
      <div className="summary-row">
        <article className="summary-card"><span>Do zapłaty</span><strong className="amount-due">{formatMoney(totalDue)}</strong></article>
        <article className="summary-card"><span>Nadpłaty</span><strong className="amount-credit">{formatMoney(totalOverpayment)}</strong></article>
        <article className="summary-card"><span>Poprawne faktury</span><strong>{valid.length}</strong></article>
      </div>
      <div className="section-heading">
        <div><h2>Aktualne salda</h2><p>Saldo = należności + saldo początkowe − wpłaty</p></div>
        <button className="primary" onClick={props.onSend} disabled={props.busy || !props.balances.length}>
          {props.busy ? 'Przetwarzanie…' : 'Wyślij powiadomienia do wszystkich'}
        </button>
      </div>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Użytkownik</th><th>Numer telefonu</th><th>Aktualne saldo</th><th>Status</th></tr></thead>
          <tbody>
            {props.balances.map((item) => (
              <tr key={item.phoneNumber}>
                <td className="name-cell"><button className="link-button" onClick={() => props.onPreview(item.phoneNumber)}>{item.name || 'Bez nazwy'}</button></td>
                <td>{item.phoneNumber}</td>
                <td className={item.balanceCents > 0 ? 'amount-due' : item.balanceCents < 0 ? 'amount-credit' : ''}>
                  {formatMoney(Math.abs(item.balanceCents))}
                </td>
                <td><span className={`pill ${item.balanceCents > 0 ? 'pill-due' : item.balanceCents < 0 ? 'pill-credit' : ''}`}>
                  {item.balanceCents > 0 ? 'Do zapłaty' : item.balanceCents < 0 ? 'Nadpłata' : 'Rozliczono'}
                </span></td>
              </tr>
            ))}
            {!props.balances.length && <tr><td colSpan={4} className="empty-cell">Brak użytkowników. Dodaj numery w sekcji Użytkownicy.</td></tr>}
          </tbody>
        </table>
      </div>
      {props.invoices.some((invoice) => invoice.error) && (
        <p className="alert error">Niektóre faktury wymagają weryfikacji. Wysyłka jest zablokowana do czasu wyjaśnienia błędów.</p>
      )}
    </>
  );
}

function PreviewDialog(props: {
  phone: string;
  workspace: WorkspaceData;
  invoices: Invoice[];
  balances: ReturnType<typeof calculateBalances>;
  settlements: SettlementSnapshot[];
  onClose: () => void;
}) {
  const number = props.workspace.numbers.find((item) => item.phoneNumber === props.phone);
  const balance = props.balances.find((item) => item.phoneNumber === props.phone);
  if (!number || !balance) return null;
  const previous = [...props.settlements].reverse()
    .flatMap((settlement) => settlement.recipients)
    .find((recipient) => recipient.phoneNumber === props.phone);
  let message: ReturnType<typeof createRecipientMessage> | null = null;
  let error = '';
  try {
    message = createRecipientMessage(
      number,
      balance,
      props.invoices,
      props.workspace.payments,
      props.workspace.settings,
      previous,
    );
  } catch (reason) {
    error = messageOf(reason);
  }
  return (
    <div className="dialog-backdrop" onClick={props.onClose}>
      <section className="preview-dialog" role="dialog" aria-modal="true" aria-labelledby="preview-title" onClick={(event) => event.stopPropagation()}>
        <div className="section-heading">
          <div><h2 id="preview-title">Rozliczenie numeru</h2><p>{number.name} · {number.phoneNumber}</p></div>
          <button className="small-button" onClick={props.onClose} aria-label="Zamknij podgląd">Zamknij</button>
        </div>
        <div className="preview-meta"><span>Odbiorca<strong>{number.email || 'Brak adresu e-mail'}</strong></span>
          <span>Saldo<strong>{formatMoney(Math.abs(balance.balanceCents))} {balance.balanceCents > 0 ? 'do zapłaty' : balance.balanceCents < 0 ? 'nadpłaty' : '— rozliczono'}</strong></span>
        </div>
        {error ? <p className="alert error">{error}</p> : message && <>
          <p className="subject-line"><strong>Temat:</strong> {message.subject}</p>
          <pre className="message-body">{message.text}</pre>
        </>}
      </section>
    </div>
  );
}

function InvoicesView({ invoices }: { invoices: ScannedInvoice[] }) {
  return (
    <div className="panel">
      <div className="section-heading"><div><h2>Dokumenty w folderze</h2><p>PDF-y są analizowane lokalnie i nie są modyfikowane.</p></div></div>
      <div className="table-wrap">
        <table><thead><tr><th>Plik / numer faktury</th><th>Data</th><th>Wartość</th><th>Status</th></tr></thead>
          <tbody>{invoices.map((invoice, index) => <tr key={`${invoice.sourceName}-${index}`}>
            <td><strong>{invoice.invoiceNumber}</strong><span className="sub-cell">{invoice.sourceName}</span></td>
            <td>{invoice.issueDate || '—'}</td>
            <td>{formatMoney(invoice.grossTotalCents)}</td>
            <td>{invoice.error
              ? <span className="pill pill-error" title={invoice.error}>{invoice.error}</span>
              : invoice.duplicate
                ? <span className="pill">Identyczna kopia pominięta</span>
                : <span className="pill pill-credit">Zweryfikowana</span>}
            </td>
          </tr>)}
          {!invoices.length && <tr><td colSpan={4} className="empty-cell">Nie znaleziono plików PDF w głównym folderze.</td></tr>}</tbody>
        </table>
      </div>
      {invoices.filter((invoice) => !invoice.error && !invoice.duplicate).map((invoice) => (
        <details className="invoice-detail" key={invoice.sha256}>
          <summary>{invoice.invoiceNumber} — rozpoznane pozycje</summary>
          {invoice.sections.map((section) => <div key={section.phoneNumber}>
            <h3>{section.phoneNumber}</h3>
            <ul>{section.items.map((item) => <li key={item.id}>{item.name}: {formatMoney(item.billedAmountCents)}</li>)}</ul>
          </div>)}
        </details>
      ))}
    </div>
  );
}

function UsersView({ workspace, update }: { workspace: WorkspaceData; update: (action: (current: WorkspaceData) => Promise<void>) => Promise<void> }) {
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [openingBalance, setOpeningBalance] = useState('0,00');
  const [openingDate, setOpeningDate] = useState(workspace.settings.settlementStartDate);
  const [editing, setEditing] = useState<PhoneNumber | null>(null);
  const [editingBalance, setEditingBalance] = useState('');
  const [formError, setFormError] = useState('');

  async function addNumber(event: FormEvent) {
    event.preventDefault();
    setFormError('');
    try {
      const phoneNumber = normalizePhone(phone);
      if (workspace.numbers.some((item) => item.phoneNumber === phoneNumber)) throw new Error('Ten numer już istnieje.');
      const record: PhoneNumber = {
        phoneNumber,
        name: name.trim(),
        email: email.trim(),
        openingBalanceCents: parseMoney(openingBalance),
        openingBalanceDate: openingDate,
        enabled: true,
      };
      if (!record.name || !record.openingBalanceDate) throw new Error('Podaj nazwę oraz datę salda początkowego.');
      if (record.email && !isValidEmail(record.email)) throw new Error('Podaj prawidłowy adres e-mail.');
      await update((current) => saveNumbers(current, [...current.numbers, record]));
      setPhone(''); setName(''); setEmail(''); setOpeningBalance('0,00');
    } catch (reason) { setFormError(messageOf(reason)); }
  }

  async function saveEdit(event: FormEvent) {
    event.preventDefault();
    if (!editing) return;
    setFormError('');
    try {
      if (!editing.name.trim() || !editing.openingBalanceDate) throw new Error('Nazwa i data salda początkowego są wymagane.');
      if (editing.email && !isValidEmail(editing.email)) throw new Error('Podaj prawidłowy adres e-mail.');
      const updated = { ...editing, openingBalanceCents: parseMoney(editingBalance) };
      await update((current) => saveNumbers(current, current.numbers.map((number) =>
        number.phoneNumber === editing.phoneNumber ? updated : number,
      )));
      setEditing(null);
    } catch (reason) { setFormError(messageOf(reason)); }
  }

  return (
    <div className="two-column">
      <div className="panel">
        <div className="section-heading"><div><h2>Numery telefonów</h2><p>Każdy numer posiada niezależne saldo i historię.</p></div></div>
        {editing && <form className="edit-user-form" onSubmit={saveEdit}>
          <strong>Edytuj {editing.phoneNumber}</strong>
          <label>Nazwa<input value={editing.name} onChange={(event) => setEditing({ ...editing, name: event.target.value })} required /></label>
          <label>Adres e-mail<input type="email" value={editing.email} onChange={(event) => setEditing({ ...editing, email: event.target.value })} /></label>
          <div className="inline-inputs">
            <label>Saldo początkowe<input value={editingBalance} onChange={(event) => setEditingBalance(event.target.value)} /></label>
            <label>Data salda<input type="date" value={editing.openingBalanceDate} onChange={(event) => setEditing({ ...editing, openingBalanceDate: event.target.value })} required /></label>
          </div>
          {formError && <p className="alert error">{formError}</p>}
          <div className="button-row"><button className="primary" type="submit">Zapisz zmiany</button><button className="secondary" type="button" onClick={() => setEditing(null)}>Anuluj</button></div>
        </form>}
        <div className="table-wrap"><table><thead><tr><th>Nazwa</th><th>Telefon</th><th>E-mail</th><th>Wysyłka</th><th /></tr></thead>
          <tbody>{workspace.numbers.map((number) => <tr key={number.phoneNumber}>
            <td className="name-cell">{number.name}</td><td>{number.phoneNumber}</td><td>{number.email || '—'}</td>
            <td>{number.enabled ? 'Aktywna' : 'Wyłączona'}</td>
            <td><button className="small-button" onClick={() => {
              setEditing({ ...number });
              setEditingBalance(centsToMoney(number.openingBalanceCents));
            }}>Edytuj</button>
              <button className="small-button" onClick={() => update((current) => saveNumbers(current, current.numbers.map((item) =>
              item.phoneNumber === number.phoneNumber ? { ...item, enabled: !item.enabled } : item,
            )))}>{number.enabled ? 'Wyłącz' : 'Włącz'}</button></td>
          </tr>)}
          {!workspace.numbers.length && <tr><td colSpan={5} className="empty-cell">Nie dodano numerów.</td></tr>}</tbody>
        </table></div>
      </div>
      <form className="panel form-panel" onSubmit={addNumber}>
        <h2>Dodaj numer</h2>
        <label>Numer telefonu<input value={phone} onChange={(event) => setPhone(event.target.value)} placeholder="+48 500 000 000" required /></label>
        <label>Imię i nazwisko / etykieta<input value={name} onChange={(event) => setName(event.target.value)} required /></label>
        <label>Adres e-mail<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        <label>Saldo początkowe<input value={openingBalance} onChange={(event) => setOpeningBalance(event.target.value)} /></label>
        <label>Data rozpoczęcia<input type="date" value={openingDate} onChange={(event) => setOpeningDate(event.target.value)} required /></label>
        {formError && <p className="alert error">{formError}</p>}
        <button className="primary" type="submit">Dodaj użytkownika</button>
      </form>
    </div>
  );
}

function PaymentsView({ workspace, update }: { workspace: WorkspaceData; update: (action: (current: WorkspaceData) => Promise<void>) => Promise<void> }) {
  const [phone, setPhone] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [filter, setFilter] = useState('');
  const [formError, setFormError] = useState('');
  const [editingPaymentId, setEditingPaymentId] = useState<string | null>(null);
  const sorted = [...workspace.payments]
    .filter((payment) => !filter || payment.phoneNumber === filter)
    .sort((a, b) => b.paymentDatetime.localeCompare(a.paymentDatetime));

  async function savePayment(event: FormEvent) {
    event.preventDefault();
    setFormError('');
    try {
      const selected = workspace.numbers.find((number) => number.phoneNumber === phone);
      if (!selected) throw new Error('Wybierz użytkownika z listy.');
      if (!date || !time) throw new Error('Podaj rzeczywistą datę i godzinę wpłaty.');
      const amountCents = parseMoney(amount);
      if (amountCents <= 0) throw new Error('Kwota wpłaty musi być większa od zera.');
      const paymentDatetime = warsawDateTime(date, time);
      const duplicate = workspace.payments.some((payment) => payment.id !== editingPaymentId && payment.phoneNumber === phone
        && payment.paymentDatetime === paymentDatetime && payment.amountCents === amountCents);
      if (duplicate && !window.confirm('Istnieje już wpłata z tą samą datą, godziną, kwotą i numerem. Czy na pewno zapisać kolejną?')) return;
      const previous = workspace.payments.find((payment) => payment.id === editingPaymentId);
      const payment: Payment = {
        id: previous?.id ?? crypto.randomUUID(),
        paymentDatetime,
        phoneNumber: phone,
        amountCents,
        createdAt: previous?.createdAt ?? new Date().toISOString(),
      };
      await update((current) => savePayments(
        current,
        editingPaymentId
          ? current.payments.map((entry) => entry.id === editingPaymentId ? payment : entry)
          : [...current.payments, payment],
      ));
      setEditingPaymentId(null);
      setAmount(''); setDate(''); setTime('');
    } catch (reason) { setFormError(messageOf(reason)); }
  }

  return (
    <div className="panel">
      <div className="section-heading"><div><h2>Wpłaty</h2><p>Wpłaty są przypisane do numeru i odejmowane od jego salda.</p></div></div>
      <form className="payment-form" onSubmit={savePayment}>
        <label>Użytkownik<select value={phone} onChange={(event) => setPhone(event.target.value)} required>
          <option value="">Wybierz użytkownika</option>
          {workspace.numbers.map((number) => <option value={number.phoneNumber} key={number.phoneNumber}>{number.name} — {number.phoneNumber}</option>)}
        </select></label>
        <label>Kwota<input value={amount} onChange={(event) => setAmount(event.target.value)} placeholder="0,00" required /></label>
        <label>Data wpłaty<input type="date" value={date} onChange={(event) => setDate(event.target.value)} required /></label>
        <label>Godzina<input type="time" value={time} onChange={(event) => setTime(event.target.value)} required /></label>
        <button className="primary" type="submit">{editingPaymentId ? 'Zapisz zmiany' : 'Zapisz wpłatę'}</button>
        {editingPaymentId && <button className="secondary" type="button" onClick={() => {
          setEditingPaymentId(null); setAmount(''); setDate(''); setTime('');
        }}>Anuluj</button>}
      </form>
      {formError && <p className="alert error">{formError}</p>}
      <div className="filter-row"><label>Filtruj po użytkowniku<select value={filter} onChange={(event) => setFilter(event.target.value)}>
        <option value="">Wszyscy</option>{workspace.numbers.map((number) => <option key={number.phoneNumber} value={number.phoneNumber}>{number.name} — {number.phoneNumber}</option>)}
      </select></label></div>
      <div className="table-wrap"><table><thead><tr><th>Data i godzina</th><th>Użytkownik</th><th>Kwota</th><th /></tr></thead>
        <tbody>{sorted.map((payment) => {
          const user = workspace.numbers.find((number) => number.phoneNumber === payment.phoneNumber);
          return <tr key={payment.id}><td>{payment.paymentDatetime.replace('T', ' ')}</td><td>{user?.name ?? payment.phoneNumber}</td>
            <td>{formatMoney(payment.amountCents)}</td><td><button className="small-button" onClick={() => {
              setEditingPaymentId(payment.id);
              setPhone(payment.phoneNumber);
              setAmount(centsToMoney(payment.amountCents));
              setDate(payment.paymentDatetime.slice(0, 10));
              setTime(payment.paymentDatetime.slice(11, 16));
            }}>Edytuj</button><button className="small-button danger-text" onClick={() => {
              if (window.confirm('Usunąć tę wpłatę? Przed zmianą zostanie utworzona kopia zapasowa.')) {
                void update((current) => savePayments(current, current.payments.filter((entry) => entry.id !== payment.id)));
              }
            }}>Usuń</button></td></tr>;
        })}
        {!sorted.length && <tr><td colSpan={4} className="empty-cell">Brak wpłat.</td></tr>}</tbody>
      </table></div>
    </div>
  );
}

function SettingsView({ workspace, update }: { workspace: WorkspaceData; update: (action: (current: WorkspaceData) => Promise<void>) => Promise<void> }) {
  const [settings, setSettings] = useState(workspace.settings);
  const [ruleService, setRuleService] = useState('');
  const [ruleOriginal, setRuleOriginal] = useState('');
  const [ruleTarget, setRuleTarget] = useState('');
  const [ruleDate, setRuleDate] = useState('');
  const [ruleDateTo, setRuleDateTo] = useState('');
  const [rulePhone, setRulePhone] = useState('');
  const [formError, setFormError] = useState('');

  async function save(event: FormEvent) {
    event.preventDefault();
    if (settings.customerAccountNumber && !/^\d+$/.test(settings.customerAccountNumber)) {
      setFormError('Numer konta klienta może zawierać tylko cyfry.'); return;
    }
    setFormError('');
    await update((current) => saveSettings(current, settings));
  }

  async function addRule(event: FormEvent) {
    event.preventDefault();
    try {
      const rule = {
        service: ruleService.trim(),
        originalAmountCents: parseMoney(ruleOriginal),
        targetAmountCents: parseMoney(ruleTarget),
        validFrom: ruleDate,
        validTo: ruleDateTo || null,
        phoneNumber: rulePhone.trim() ? normalizePhone(rulePhone) : null,
      };
      if (!rule.service || !rule.validFrom) throw new Error('Uzupełnij nazwę usługi i datę obowiązywania.');
      await update((current) => saveRules(current, [...current.rules, rule]));
      setRuleService(''); setRuleOriginal(''); setRuleTarget(''); setRuleDate(''); setRuleDateTo(''); setRulePhone('');
    } catch (reason) { setFormError(messageOf(reason)); }
  }

  return (
    <div className="two-column settings-layout">
      <form className="panel form-panel" onSubmit={save}>
        <h2>Konfiguracja rozliczeń</h2>
        <label>Numer konta klienta Play<input value={settings.customerAccountNumber} onChange={(event) => setSettings({ ...settings, customerAccountNumber: event.target.value })} /></label>
        <label>Data rozpoczęcia rozliczeń<input type="date" value={settings.settlementStartDate} onChange={(event) => setSettings({ ...settings, settlementStartDate: event.target.value })} /></label>
        <label>Rachunek bankowy do wpłat<input value={settings.bankAccountNumber} onChange={(event) => setSettings({ ...settings, bankAccountNumber: event.target.value })} /></label>
        <label>Numer BLIK<input value={settings.blikPhoneNumber} onChange={(event) => setSettings({ ...settings, blikPhoneNumber: event.target.value })} /></label>
        <label>Nazwa nadawcy<input value={settings.senderName} onChange={(event) => setSettings({ ...settings, senderName: event.target.value })} /></label>
        <label>Google OAuth Client ID<input value={settings.googleClientId} onChange={(event) => setSettings({ ...settings, googleClientId: event.target.value })} /></label>
        <label>Szablon tematu (użyj {'{{phoneNumber}}'})<input value={settings.emailSubjectTemplate} onChange={(event) => setSettings({ ...settings, emailSubjectTemplate: event.target.value })} /></label>
        <label>Wstęp do wiadomości (opcjonalnie; podsumowanie jest dodawane automatycznie)
          <textarea rows={3} value={settings.emailBodyTemplate} onChange={(event) => setSettings({ ...settings, emailBodyTemplate: event.target.value })} />
        </label>
        {formError && <p className="alert error">{formError}</p>}
        <button className="primary" type="submit">Zapisz ustawienia</button>
      </form>
      <div className="panel">
        <h2>Reguły cenowe</h2>
        <p className="muted">Reguła zastępuje konkretną cenę brutto dla nazwy usługi. Bez reguły pozostaje cena z faktury.</p>
        <form className="form-panel compact-form" onSubmit={addRule}>
          <label>Usługa<input value={ruleService} onChange={(event) => setRuleService(event.target.value)} required /></label>
          <div className="inline-inputs"><label>Cena oryginalna<input value={ruleOriginal} onChange={(event) => setRuleOriginal(event.target.value)} required /></label>
            <label>Cena docelowa<input value={ruleTarget} onChange={(event) => setRuleTarget(event.target.value)} required /></label></div>
          <div className="inline-inputs">
            <label>Obowiązuje od<input type="date" value={ruleDate} onChange={(event) => setRuleDate(event.target.value)} required /></label>
            <label>Obowiązuje do (opcjonalnie)<input type="date" value={ruleDateTo} onChange={(event) => setRuleDateTo(event.target.value)} /></label>
          </div>
          <label>Numer telefonu (puste = reguła ogólna)<input value={rulePhone} onChange={(event) => setRulePhone(event.target.value)} placeholder="+48 500 000 000" /></label>
          <button className="secondary" type="submit">Dodaj regułę</button>
        </form>
        <div className="table-wrap"><table><thead><tr><th>Usługa</th><th>Oryginalna</th><th>Docelowa</th><th>Okres</th><th>Numer</th><th /></tr></thead>
          <tbody>{workspace.rules.map((rule, index) => <tr key={`${rule.service}-${index}`}>
            <td>{rule.service}</td><td>{formatMoney(rule.originalAmountCents)}</td><td>{formatMoney(rule.targetAmountCents)}</td>
            <td>{rule.validFrom} – {rule.validTo ?? 'bez końca'}</td><td>{rule.phoneNumber ?? 'Wszystkie'}</td>
            <td><button className="small-button danger-text" onClick={() => void update((current) => saveRules(current, current.rules.filter((_, itemIndex) => itemIndex !== index)))}>Usuń</button></td>
          </tr>)}</tbody>
        </table></div>
        <p className="tiny muted">Google OAuth wymaga skonfigurowania aplikacji w Google Cloud. Patrz docs/GOOGLE_OAUTH_SETUP.md.</p>
      </div>
    </div>
  );
}

function HistoryView({
  settlements,
  onRetry,
  onResolveUnknown,
  busy,
}: {
  settlements: SettlementSnapshot[];
  onRetry: (snapshot: SettlementSnapshot) => void;
  onResolveUnknown: (snapshot: SettlementSnapshot, phone: string, resolution: 'sent' | 'retry' | 'cancel') => void;
  busy: boolean;
}) {
  return <div className="panel">
    <div className="section-heading"><div><h2>Historia rozliczeń</h2><p>Migawka zachowuje treść wiadomości i saldo z chwili rozpoczęcia wysyłki.</p></div></div>
    {!settlements.length && <p className="empty-cell">Nie ma jeszcze zamkniętych rozliczeń.</p>}
    {[...settlements].reverse().map((settlement) => {
      const failed = settlement.recipients.some((recipient) => recipient.status === 'TEMPORARY_ERROR' || recipient.status === 'PENDING');
      const sent = settlement.recipients.filter((recipient) => recipient.status === 'SENT').length;
      const unknown = settlement.recipients.filter((recipient) => recipient.status === 'UNKNOWN').length;
      return <details className="history-entry" key={settlement.id}>
        <summary><strong>{new Date(settlement.createdAt).toLocaleString('pl-PL')}</strong>
          <span>{sent}/{settlement.recipients.length} przyjętych przez Gmail{unknown ? ` · ${unknown} do weryfikacji` : ''}</span></summary>
        <div className="table-wrap"><table><thead><tr><th>Numer</th><th>E-mail</th><th>Saldo</th><th>Status</th><th>Informacja / decyzja</th></tr></thead>
          <tbody>{settlement.recipients.map((recipient) => <tr key={recipient.phoneNumber}>
            <td>{recipient.phoneNumber}</td><td>{recipient.email}</td><td>{formatMoney(recipient.finalBalanceCents)}</td>
            <td>{deliveryStatus(recipient.status)}</td><td>{recipient.error ?? ''}
              {recipient.status === 'UNKNOWN' && <div className="history-actions">
                <button className="small-button" disabled={busy} onClick={() => {
                  if (window.confirm('Potwierdzasz, że ta wiadomość znajduje się w folderze Wysłane Gmaila?')) {
                    onResolveUnknown(settlement, recipient.phoneNumber, 'sent');
                  }
                }}>Potwierdź wysłanie</button>
                <button className="small-button" disabled={busy} onClick={() => {
                  if (window.confirm('Sprawdziłeś folder Wysłane Gmaila i potwierdzasz ponowne wysłanie tej samej wiadomości?')) {
                    onResolveUnknown(settlement, recipient.phoneNumber, 'retry');
                  }
                }}>Ponów ręcznie</button>
                <button className="small-button danger-text" disabled={busy} onClick={() => onResolveUnknown(settlement, recipient.phoneNumber, 'cancel')}>Anuluj</button>
              </div>}
            </td>
          </tr>)}</tbody></table></div>
        {failed && <button className="secondary" disabled={busy} onClick={() => onRetry(settlement)}>Ponów nieudane wysyłki</button>}
        <details className="message-preview"><summary>Podgląd zapisanych wiadomości</summary>
          {settlement.recipients.map((recipient) => <article key={recipient.phoneNumber}>
            <h3>{recipient.phoneNumber} — {recipient.subject}</h3><pre>{recipient.text}</pre>
          </article>)}
        </details>
      </details>;
    })}
  </div>;
}

async function sendWithRetry(recipient: SettlementRecipient, beforeAttempt: () => Promise<void>): Promise<string> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await beforeAttempt();
    } catch (reason) {
      const error = new Error(`Nie można zapisać statusu wysyłki przed próbą: ${messageOf(reason)}`);
      Object.assign(error, { preflight: true });
      throw error;
    }
    try {
      return await sendGmailMessage({
        to: recipient.email,
        subject: recipient.subject,
        text: recipient.text,
        html: recipient.html,
      });
    } catch (reason) {
      lastError = reason;
      const error = reason as Error & { status?: number; retryAfter?: string | null };
      const status = error.status;
      if (status === undefined || (status !== 429 && status < 500) || status === 401 || attempt === 2) throw reason;
      const delay = parseRetryAfter(error.retryAfter) ?? 750 * (2 ** attempt);
      await new Promise((resolve) => window.setTimeout(resolve, delay));
    }
  }
  throw lastError;
}

function deliveryStatus(status: SettlementRecipient['status']): string {
  return ({
    PENDING: 'Oczekuje',
    SENDING: 'Wysyłanie',
    SENT: 'Przyjęta przez Gmail',
    TEMPORARY_ERROR: 'Błąd tymczasowy',
    PERMANENT_ERROR: 'Błąd trwały',
    UNKNOWN: 'Do weryfikacji',
    CANCELLED: 'Anulowana',
  })[status];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isValidEmail(value: string): boolean {
  return value.length <= 254
    && !/[\r\n]/.test(value)
    && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value);
}

function centsToMoney(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const absolute = Math.abs(cents);
  return `${sign}${Math.floor(absolute / 100)},${String(absolute % 100).padStart(2, '0')}`;
}

function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : Math.max(0, timestamp - Date.now());
}
