const SCOPE = 'https://www.googleapis.com/auth/gmail.send';
let accessToken: string | null = null;

interface TokenResponse {
  access_token?: string;
  error?: string;
}

interface TokenClientError {
  type: 'popup_failed_to_open' | 'popup_closed' | 'unknown';
}

interface TokenClient {
  requestAccessToken(options?: { prompt?: string }): void;
}

declare global {
  interface Window {
    google?: {
      accounts?: {
        oauth2?: {
          initTokenClient(options: {
            client_id: string;
            scope: string;
            callback: (response: TokenResponse) => void;
            error_callback: (error: TokenClientError) => void;
          }): TokenClient;
        };
      };
    };
  }
}

export async function authorizeGmail(clientId: string): Promise<void> {
  if (!clientId.trim()) throw new Error('Uzupełnij Google OAuth Client ID w ustawieniach.');
  if (!window.google?.accounts?.oauth2) {
    throw new Error('Usługa logowania Google nie jest jeszcze gotowa. Odśwież stronę i spróbuj ponownie.');
  }
  const oauth = window.google?.accounts?.oauth2;
  if (!oauth) throw new Error('Nie udało się załadować Google Identity Services.');
  return new Promise((resolve, reject) => {
    const tokenClient = oauth.initTokenClient({
      client_id: clientId,
      scope: SCOPE,
      error_callback: (response) => reject(new Error(`Autoryzacja Google przerwana: ${response.type}.`)),
      callback: (response) => {
        if (response.error || !response.access_token) {
          accessToken = null;
          reject(new Error(response.error ?? 'Autoryzacja Google nie zwróciła tokenu.'));
          return;
        }
        accessToken = response.access_token;
        resolve();
      },
    });
    tokenClient.requestAccessToken({ prompt: 'select_account' });
  });
}

export async function preloadGoogleIdentityServices(): Promise<void> {
  await loadGoogleIdentityServices();
}

export async function sendGmailMessage(input: {
  to: string;
  subject: string;
  text: string;
  html: string;
}): Promise<string> {
  if (!accessToken) throw new Error('Wymagana jest ponowna autoryzacja Gmail.');
  const raw = encodeMimeMessage(input);
  const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw }),
  });
  if (!response.ok) {
    const error = new Error(`Gmail API zwróciło błąd HTTP ${response.status}.`);
    Object.assign(error, { status: response.status, retryAfter: response.headers.get('Retry-After') });
    throw error;
  }
  const result = await response.json() as { id?: string };
  if (!result.id) throw new Error('Gmail API nie zwróciło identyfikatora wiadomości.');
  return result.id;
}

function encodeMimeMessage(input: { to: string; subject: string; text: string; html: string }): string {
  const boundary = `alternative_${crypto.randomUUID().replaceAll('-', '')}`;
  const subject = `=?UTF-8?B?${btoa(unescape(encodeURIComponent(input.subject)))}?=`;
  const mime = [
    `To: ${input.to}`,
    `Subject: ${subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    btoa(unescape(encodeURIComponent(input.text))),
    `--${boundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    btoa(unescape(encodeURIComponent(input.html))),
    `--${boundary}--`,
  ].join('\r\n');
  return btoa(unescape(encodeURIComponent(mime)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function loadGoogleIdentityServices(): Promise<void> {
  if (window.google?.accounts?.oauth2) return;
  await new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>('script[data-google-identity]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('Nie można załadować Google Identity Services.')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.dataset.googleIdentity = 'true';
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Nie można załadować Google Identity Services.'));
    document.head.append(script);
  });
}
