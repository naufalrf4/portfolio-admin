function getAllowedEmails(): string[] {
  return (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

export function isEmailAllowed(email: string | null | undefined): boolean {
  if (!email) return false;
  return getAllowedEmails().includes(email.toLowerCase());
}

export function getValidatedUserRole(
  email: string | null | undefined,
  userExists: boolean
): 'ADMIN' | 'USER' {
  return userExists && isEmailAllowed(email) ? 'ADMIN' : 'USER';
}
