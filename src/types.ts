export type Env = {
  DB: D1Database;
  FILES: R2Bucket;
  JWT_SECRET: string;
  ENVIRONMENT?: string;
};

export type Role = 'super_admin' | 'landlord' | 'manager' | 'tenant';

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
};
