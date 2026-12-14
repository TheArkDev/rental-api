export type Env = {
  DB: D1Database;
  FILES: R2Bucket;
  JWT_SECRET: string;
  ENVIRONMENT?: string;

  PUBLIC_URL?: string;            // e.g. https://rental-api.<you>.workers.dev (used for M-Pesa callback + receipt links)
  APP_NAME?: string;
  DEBUG_ERRORS?: string;          // '1' = include the underlying error text in 500 responses (never leave on in production)
  INVOICE_LEAD_DAYS?: string;     // generate invoices N days before the due date (default 5)

  // M-Pesa Daraja (STK push). MPESA_ENV: 'mock' (local dev, no network) | 'sandbox' | 'production'
  MPESA_ENV?: string;
  MPESA_CONSUMER_KEY?: string;
  MPESA_CONSUMER_SECRET?: string;
  MPESA_SHORTCODE?: string;
  MPESA_PASSKEY?: string;
  MPESA_TRANSACTION_TYPE?: string; // CustomerPayBillOnline (default) | CustomerBuyGoodsOnline
  MPESA_CALLBACK_SECRET?: string;  // long random string embedded in the callback URL path

  // Africa's Talking SMS
  AT_USERNAME?: string;
  AT_API_KEY?: string;
  AT_SENDER_ID?: string;

  // Resend e-mail
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
};

export type Role = 'super_admin' | 'landlord' | 'manager' | 'caretaker' | 'tenant';

export type AuthUser = {
  id: string;
  orgId: string | null;
  role: Role;
};

export type Vars = { user: AuthUser };

export type AppEnv = { Bindings: Env; Variables: Vars };

export type UserRow = {
  id: string;
  organization_id: string | null;
  role: Role;
  full_name: string;
  email: string | null;
  phone: string | null;
  password_hash: string | null;
  avatar_url: string | null;
  is_active: number;
  /** 'view_only' = caretaker (stored as role 'manager'; see src/lib/roles.ts) */
  access?: 'full' | 'view_only';
};
