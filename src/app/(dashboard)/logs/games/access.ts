import { redirect } from 'next/navigation';
import { isDemoAuthEnabled, safeAuth } from '@/lib/auth';
import { isEmailAllowed } from '@/lib/auth-security';

export async function requireGameLogAccess() {
  const session = await safeAuth();
  if (!session?.user) redirect('/auth/signin');
  if (session.user.role !== 'ADMIN' || !isEmailAllowed(session.user.email)) {
    redirect('/unauthorized');
  }
  return { canModerate: !isDemoAuthEnabled() };
}
