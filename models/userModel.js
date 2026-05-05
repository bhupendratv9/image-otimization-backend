// INSERT_YOUR_CODE

import clickhouseClient from '../config/clickhouseClient.js';
import bcrypt from 'bcrypt';
import { formatLocalDateTime } from '../utils/commonHelper.js';

const USERS_TABLE = 'admin_users';
const DATABASE = 'metrics';
const BCRYPT_ROUNDS = 12; // slightly stronger than default 10

// Very lightweight email format check – business rules can extend this
const EMAIL_REGEX =
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Basic password policy:
 * - Minimum 8 characters
 * - At least one letter and one digit
 * Adjust this to your business/security requirements.
 */
function isPasswordStrong(password) {
  if (typeof password !== 'string') return false;
  if (password.length < 8 || password.length > 128) return false;

  const hasLetter = /[A-Za-z]/.test(password);
  const hasDigit = /\d/.test(password);

  return hasLetter && hasDigit;
}

/**
 * Normalize and validate user registration input.
 * Throws an Error when validation fails so callers can respond appropriately.
 *
 * @param {string} emailRaw
 * @param {string} passwordRaw
 * @returns {{ email: string, password: string }}
 */
function normalizeAndValidateCredentials(emailRaw, passwordRaw) {
  const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
  const password = typeof passwordRaw === 'string' ? passwordRaw : '';

  if (!email || !EMAIL_REGEX.test(email)) {
    throw new Error('INVALID_EMAIL');
  }

  if (!isPasswordStrong(password)) {
    throw new Error('WEAK_PASSWORD');
  }

  return { email, password };
}

/**
 * Registers a new user with email and hashed password
 * @param {string} email - User's email address (raw input)
 * @param {string} password - The plaintext password (raw input)
 * @returns {Promise<{ success: boolean; code?: string }>}
 *  - success: true when user created
 *  - code:
 *      - 'EMAIL_EXISTS' when email already registered
 *      - 'INVALID_EMAIL' or 'WEAK_PASSWORD' on validation failures
 */
export async function registerUser(email, password) {
  let normalized;
  try {
    normalized = normalizeAndValidateCredentials(email, password);
  } catch (err) {
    if (err instanceof Error && (err.message === 'INVALID_EMAIL' || err.message === 'WEAK_PASSWORD')) {
      return { success: false, code: err.message };
    }
    // Unexpected validation error – rethrow for upstream handling
    throw err;
  }

  const { email: safeEmail, password: safePassword } = normalized;

  // Check if user already exists
  const checkQuery = `
    SELECT count() AS cnt 
    FROM ${DATABASE}.${USERS_TABLE} 
    WHERE email = {email:String}
  `;

  const checkResult = await clickhouseClient.query({
    query: checkQuery,
    format: 'JSON',
    query_params: { email: safeEmail }
  });

  const rows = await checkResult.json();
  const count = rows?.data?.[0]?.cnt ?? 0;

  if (count > 0) {
    return { success: false, code: 'EMAIL_EXISTS' };
  }

  // Hash the password with bcrypt using a stronger cost factor
  const hashedPassword = await bcrypt.hash(safePassword, BCRYPT_ROUNDS);

  // Insert user into admin_users table.
  // NOTE: table schema uses `password_hash` (not `password`).
  // `created_at` is included so the row is fully populated.
  const insertValues = [
    { email: safeEmail, password_hash: hashedPassword, created_at: formatLocalDateTime(new Date()) }
  ];

  await clickhouseClient.insert({
    table: `${DATABASE}.${USERS_TABLE}`,
    values: insertValues,
    format: 'JSONEachRow'
  });

  return { success: true };
}

/**
 * Authenticate a user by email + password.
 * Returns a generic INVALID_CREDENTIALS code on auth failure (do not reveal whether user exists).
 *
 * @param {string} email
 * @param {string} password
 * @returns {Promise<{ success: boolean; code?: string; user?: { user_id?: number; email: string } }>}
 */
export async function loginUser(email, password) {
  const safeEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const safePassword = typeof password === 'string' ? password : '';

  // Basic input validation (login should not enforce "strong password" rules)
  if (!safeEmail || !EMAIL_REGEX.test(safeEmail) || !safePassword) {
    return { success: false, code: 'INVALID_CREDENTIALS' };
  }

  const query = `
    SELECT user_id, email, password_hash
    FROM ${DATABASE}.${USERS_TABLE}
    WHERE email = {email:String}
    LIMIT 1
  `;

  const result = await clickhouseClient.query({
    query,
    format: 'JSON',
    query_params: { email: safeEmail }
  });

  const rows = await result.json();
  const row = rows?.data?.[0];

  // To reduce timing differences, always do a bcrypt compare.
  const hashToCompare =
    typeof row?.password_hash === 'string' && row.password_hash.length > 0
      ? row.password_hash
      : '$2b$12$CwTycUXWue0Thq9StjUM0uJ8r5d8v1Z8rV2iP2YbB7v0m3xWwQYl2'; // valid dummy bcrypt hash

  const ok = await bcrypt.compare(safePassword, hashToCompare);

  if (!row || !ok) {
    return { success: false, code: 'INVALID_CREDENTIALS' };
  }

  return {
    success: true,
    user: {
      user_id: row.user_id,
      email: row.email
    }
  };
}
