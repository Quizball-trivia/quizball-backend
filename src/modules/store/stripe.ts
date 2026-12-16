import { stripeMode } from './stripe-mode.js';
import Stripe from 'stripe';
import { config } from '../../core/config.js';

export const stripe = stripeMode() && config.STRIPE_SECRET_KEY
  ? new Stripe(config.STRIPE_SECRET_KEY, { apiVersion: '2026-01-28.clover' })
  : null;
