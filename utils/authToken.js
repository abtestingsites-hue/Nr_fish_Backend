export function getAuthCookieOptions() {
  const isCrossSite = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
  return {
    httpOnly: true,
    secure: isCrossSite,
    sameSite: isCrossSite ? 'none' : 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

export function getClearCookieOptions() {
  const isCrossSite = process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER);
  return {
    httpOnly: true,
    secure: isCrossSite,
    sameSite: isCrossSite ? 'none' : 'strict',
  };
}

export function extractBearerToken(req) {
  const authHeader = req?.headers?.authorization || '';
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    return token || null;
  }
  return null;
}
