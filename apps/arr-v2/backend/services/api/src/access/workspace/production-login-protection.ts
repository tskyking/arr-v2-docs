import { AccessError } from '../domain.js';
import { sha256 } from './model.js';
import type { WorkspaceTx } from './store.js';

export const PRODUCTION_LOGIN_FAILURE_POLICY = { account: 30, accountIp: 8, windowMs: 15 * 60_000 } as const;
const KIND = 'production-login-failure';
type FailureWindow = { count: number; expires: string };
/** Internal outcome: throw only AFTER commit, so rejected credentials don't roll back counters. */
export class ProductionLoginRejected {
  constructor(public readonly error: AccessError) {}
}

/** Called inside the workspace's database row-lock transaction (shared across instances).
 * The caller supplies the canonical identifier and the handler-supplied IP hash.
 * Associate success clears its failure windows. Staff fallback success does not touch them.
 */
export async function protectProductionLogin(
  tx: WorkspaceTx, identifier: string, ipHash: string,
  authenticate: () => Promise<any>, at = Date.now(),
  onCredentialRejection?: () => Promise<any>, legacyIdentifier?: string,
): Promise<any> {
  const keysFor = (value: string) => {
    const account = sha256(value);
    return [`account:${account}`, `account-ip:${sha256(account + ':' + ipHash)}`];
  };
  const keys = keysFor(identifier);
  const legacyKeys = legacyIdentifier ? keysFor(legacyIdentifier) : [];
  const maxima = [PRODUCTION_LOGIN_FAILURE_POLICY.account, PRODUCTION_LOGIN_FAILURE_POLICY.accountIp];
  const activeWindows = async (windowKeys: string[]) => {
    const windows = await Promise.all(windowKeys.map(key => tx.get<FailureWindow>(KIND, key)));
    return windows.map(w => w && Date.parse(w.expires) > at ? w : undefined);
  };
  const [active, legacy] = await Promise.all([activeWindows(keys), activeWindows(legacyKeys)]);
  // Count legacy failures only until their own expiry; all new failures use the Operator key.
  if (maxima.some((max, i) => (active[i]?.count ?? 0) + (legacy[i]?.count ?? 0) >= max))
    return new ProductionLoginRejected(new AccessError(429, 'Too many unsuccessful sign-in attempts for this account. Please try again in 15 minutes.'));
  let result;
  try {
    result = await authenticate();
  } catch (error) {
    if (!(error instanceof AccessError) || error.status !== 401) throw error;
    // An accepted Staff login (or a Staff throttle) is not an Associate failure.
    const fallback = await onCredentialRejection?.();
    if (fallback !== undefined) return fallback;
    for (let i = 0; i < keys.length; i++) {
      const old = active[i];
      await tx.put(KIND, keys[i], { count: (old?.count || 0) + 1,
        expires: old?.expires || new Date(at + PRODUCTION_LOGIN_FAILURE_POLICY.windowMs).toISOString() });
    }
    return new ProductionLoginRejected(error);
  }
  for (const key of [...keys, ...legacyKeys]) await tx.remove(KIND, key);
  return result;
}
