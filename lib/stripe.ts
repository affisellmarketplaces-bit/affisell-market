import Stripe from 'stripe'

import { assertStripeKeyMode } from '@/lib/stripe-mode'

/**
 * The single Stripe client of every money path. Fails closed when the key's mode (test / live) differs from the
 * environment's declared `AFFISELL_STRIPE_MODE` (lib/stripe-mode.ts): a test key can never reconcile or pay in an
 * environment declared live, and the reverse.
 */
export function getStripeClient() {
  const key = process.env.STRIPE_SECRET_KEY
  if (!key) throw new Error('Missing STRIPE_SECRET_KEY')
  assertStripeKeyMode(key)
  return new Stripe(key)
}
