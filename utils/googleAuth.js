const PUBLIC_GOOGLE_CLIENT_ID =
  '783130332417-1v7m36inj0hab65p6qg2g0624sr7he71.apps.googleusercontent.com';

export async function verifyGoogleIdToken(credential) {
  if (!credential) {
    throw new Error('Google credential token is required.');
  }

  const clientId = process.env.GOOGLE_CLIENT_ID || PUBLIC_GOOGLE_CLIENT_ID;

  const response = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
  );
  const data = await response.json();

  if (!response.ok || data.error_description || data.error) {
    throw new Error(data.error_description || data.error || 'Invalid Google token.');
  }

  if (data.aud !== clientId) {
    throw new Error('Google token client ID mismatch.');
  }

  const isVerified = data.email_verified === true || data.email_verified === 'true';
  if (!isVerified || !data.email) {
    throw new Error('Google email address is not verified.');
  }

  return {
    googleId: data.sub,
    email: String(data.email).trim().toLowerCase(),
    name: String(data.name || data.email.split('@')[0]).trim(),
    picture: data.picture || ''
  };
}

export function parseEmailAllowlist(raw) {
  return String(raw || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function isAuthorizedAdminEmail(email) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return false;
  const primary = String(process.env.SELLER_EMAIL || '').trim().toLowerCase();
  const extra = parseEmailAllowlist(process.env.ADMIN_GOOGLE_EMAILS);
  return target === primary || extra.includes(target);
}

export function isAuthorizedBillingEmail(email) {
  const target = String(email || '').trim().toLowerCase();
  if (!target) return false;
  if (isAuthorizedAdminEmail(target)) return true;
  const billingEmail = String(process.env.BILLING_EMAIL || 'billing@nrseafood.com').trim().toLowerCase();
  const extra = parseEmailAllowlist(process.env.BILLING_GOOGLE_EMAILS);
  return target === billingEmail || extra.includes(target);
}
