export interface PhoneNumber {
  phoneNumber: string;
  name: string;
  email: string;
  openingBalanceCents: number;
  openingBalanceDate: string;
  enabled: boolean;
}

export interface Payment {
  id: string;
  paymentDatetime: string;
  phoneNumber: string;
  amountCents: number;
  createdAt: string;
}

export interface BillingRule {
  service: string;
  originalAmountCents: number;
  targetAmountCents: number;
  validFrom: string;
  validTo: string | null;
  phoneNumber: string | null;
}

export interface InvoiceItem {
  id: string;
  invoiceNumber: string;
  phoneNumber: string;
  category: string;
  name: string;
  periodFrom: string | null;
  periodTo: string | null;
  quantity: string | null;
  unit: string | null;
  originalAmountCents: number;
  billedAmountCents: number;
  sourcePage: number;
}

export interface Invoice {
  invoiceNumber: string;
  issueDate: string;
  customerAccountNumber: string;
  grossTotalCents: number;
  sections: Array<{
    phoneNumber: string;
    controlTotalCents: number;
    items: InvoiceItem[];
  }>;
  sha256: string;
  sourceName: string;
  error?: string;
}

export interface ApplicationSettings {
  schemaVersion: number;
  customerAccountNumber: string;
  settlementStartDate: string;
  currency: 'PLN';
  timezone: 'Europe/Warsaw';
  bankAccountNumber: string;
  blikPhoneNumber: string;
  senderName: string;
  googleClientId: string;
  emailSubjectTemplate: string;
  emailBodyTemplate: string;
}

export interface BillingResult {
  phoneNumber: string;
  name: string;
  balanceCents: number;
  chargesCents: number;
  paymentsCents: number;
}

export const DEFAULT_SETTINGS: ApplicationSettings = {
  schemaVersion: 1,
  customerAccountNumber: '',
  settlementStartDate: '',
  currency: 'PLN',
  timezone: 'Europe/Warsaw',
  bankAccountNumber: '',
  blikPhoneNumber: '',
  senderName: '',
  googleClientId: '',
  emailSubjectTemplate: 'Rozliczenie telefonu – {{phoneNumber}}',
  emailBodyTemplate: '',
};

export const CSV_HEADERS = {
  numbers: 'phone_number;name;email;opening_balance;opening_balance_date;enabled',
  payments: 'id;payment_datetime;phone_number;amount;created_at',
  rules: 'service;original_amount;target_amount;valid_from;valid_to;phone_number',
} as const;
