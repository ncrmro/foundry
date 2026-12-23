export interface EnsureUserOptions {
  baseUrl: string;
  adminToken: string;
  username: string;
  email: string;
  password?: string;
  repos?: string[];
  permission?: "read" | "write" | "admin";
  allowMergeBranch?: string;
}

export interface EnsureUserResult {
  username: string;
  email: string;
  password: string;
  token: string;
  created: boolean;
  repos: string[];
}

export function ensureUser(opts: EnsureUserOptions): Promise<EnsureUserResult>;
