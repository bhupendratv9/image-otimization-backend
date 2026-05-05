import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

function mustGetEnv(name) {
  const value = process.env[name];
  if (!value || typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseSecondsFromEnv(name, fallbackSeconds) {
  const raw = process.env[name];
  if (!raw) return fallbackSeconds;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallbackSeconds;
  return Math.floor(n);
}

export function createAccessToken({ userId, email }) {
  const accessTokenSecret = mustGetEnv('JWT_ACCESS_TOKEN_SECRET');
  const accessTokenTtlSeconds = parseSecondsFromEnv('JWT_ACCESS_TOKEN_TTL_SECONDS', 15 * 60);

  return jwt.sign(
    { sub: String(userId), email, type: 'access' },
    accessTokenSecret,
    { expiresIn: accessTokenTtlSeconds }
  );
}

export function createRefreshToken({ userId, email, refreshTokenId }) {
  const refreshTokenSecret = mustGetEnv('JWT_REFRESH_TOKEN_SECRET');
  const refreshTokenTtlSeconds = parseSecondsFromEnv('JWT_REFRESH_TOKEN_TTL_SECONDS', 30 * 24 * 60 * 60);

  return jwt.sign(
    { sub: String(userId), email, type: 'refresh', jti: refreshTokenId },
    refreshTokenSecret,
    { expiresIn: refreshTokenTtlSeconds }
  );
}

export function verifyRefreshToken(refreshToken) {
  const refreshTokenSecret = mustGetEnv('JWT_REFRESH_TOKEN_SECRET');
  const payload = jwt.verify(refreshToken, refreshTokenSecret);

  if (!payload || typeof payload !== 'object') {
    throw new Error('INVALID_REFRESH_TOKEN');
  }

  if (payload.type !== 'refresh') {
    throw new Error('INVALID_REFRESH_TOKEN');
  }

  const userId = typeof payload.sub === 'string' ? payload.sub : '';
  const refreshTokenId = typeof payload.jti === 'string' ? payload.jti : '';
  const email = typeof payload.email === 'string' ? payload.email : '';

  if (!userId || !refreshTokenId) {
    throw new Error('INVALID_REFRESH_TOKEN');
  }

  return { userId, email, refreshTokenId };
}

export function createRefreshTokenId() {
  return crypto.randomUUID();
}

export function hashRefreshToken(refreshToken) {
  return crypto.createHash('sha256').update(refreshToken).digest('hex');
}

export function getRefreshCookieOptions() {
  const cookieDomain = process.env.COOKIE_DOMAIN || undefined;
  const sameSiteRaw = (process.env.COOKIE_SAME_SITE || 'lax').toLowerCase();
  const sameSite =
    sameSiteRaw === 'none' || sameSiteRaw === 'strict' || sameSiteRaw === 'lax' ? sameSiteRaw : 'lax';

  const secure =
    typeof process.env.COOKIE_SECURE === 'string'
      ? process.env.COOKIE_SECURE.toLowerCase() === 'true'
      : process.env.NODE_ENV === 'production';

  const maxAgeSeconds = parseSecondsFromEnv('JWT_REFRESH_TOKEN_TTL_SECONDS', 30 * 24 * 60 * 60);

  return {
    httpOnly: true,
    secure,
    sameSite,
    domain: cookieDomain,
    path: '/api/auth/refresh',
    maxAge: maxAgeSeconds * 1000,
  };
}

