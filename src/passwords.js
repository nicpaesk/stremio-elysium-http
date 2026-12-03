import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AddonError } from './errors.js';

const derive = promisify(scrypt);
const parameters = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const format = /^scrypt-v1\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/;
const dummySalt = Buffer.alloc(16, 0x7d);
const dummyKey = Buffer.alloc(32, 0x4c);
let active = 0;

function acceptable(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256 || !password.isWellFormed()) return false;
  const length = [...password].length;
  return length >= 12 && length <= 128 && Buffer.byteLength(password, 'utf8') <= 512;
}

export function validatePassword(password) {
  if (!acceptable(password)) throw new AddonError('INVALID_PASSWORD', 'Choose a password with 12 to 128 characters.', 400);
  return password;
}

export function isPasswordHash(hash) {
  if (typeof hash !== 'string') return false;
  const match = format.exec(hash);
  if (!match) return false;
  // Require canonical encodings, not multiple spellings of the same hash.
  return Buffer.from(match[1], 'base64url').toString('base64url') === match[1] &&
    Buffer.from(match[2], 'base64url').toString('base64url') === match[2];
}

async function calculate(password, salt) {
  // Each scrypt operation uses about 32 MiB. Bound active work instead of
  // growing an unbounded queue of password strings and memory-heavy jobs.
  if (active >= 4) throw new AddonError('AUTH_BUSY', 'The server is busy checking passwords. Try again shortly.', 503);
  active++;
  try { return await derive(password, salt, 32, parameters); }
  finally { active--; }
}

export async function hashPassword(password) {
  validatePassword(password);
  const salt = randomBytes(16);
  const key = await calculate(password, salt);
  try { return `scrypt-v1$${salt.toString('base64url')}$${key.toString('base64url')}`; }
  finally { key.fill(0); }
}

export async function verifyPassword(password, hash) {
  const validInput = acceptable(password);
  const validHash = isPasswordHash(hash);
  const [, salt, encoded] = validHash ? format.exec(hash) : [];
  const expected = validHash ? Buffer.from(encoded, 'base64url') : dummyKey;
  const result = await calculate(validInput ? password : 'invalid-password-input', validHash ? Buffer.from(salt, 'base64url') : dummySalt);
  try { return timingSafeEqual(result, expected) && validInput && validHash; }
  finally { result.fill(0); }
}
