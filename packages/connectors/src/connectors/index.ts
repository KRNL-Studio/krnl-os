import type { Connector } from '../sdk.js';
import { burnAlertsConnector } from './burn-alerts.js';
import { calendarConnector, createCalendarConnector } from './calendar.js';
import { createGmailConnector, gmailConnector } from './gmail.js';
import { githubConnector } from './github.js';
import { createStripeConnector } from './stripe.js';
import { createWebhooksConnector } from './webhooks.js';

/** Builds a connector from its configuration: most are fixed, some (webhooks, stripe) depend on it. */
export interface ConnectorFactory {
  id: string;
  create(rawConfig: unknown): Connector<any>;
}

export const builtinConnectors: readonly ConnectorFactory[] = Object.freeze([
  { id: githubConnector.id, create: () => githubConnector },
  { id: 'webhooks', create: (raw: unknown) => createWebhooksConnector(raw) },
  { id: burnAlertsConnector.id, create: () => burnAlertsConnector },
  // A fresh token cache per sidecar: access tokens are never shared between workspaces.
  { id: gmailConnector.id, create: () => createGmailConnector() },
  { id: calendarConnector.id, create: () => createCalendarConnector() },
  { id: 'stripe', create: (raw: unknown) => createStripeConnector(raw) },
]);

export {
  burnAlertsConnector,
  calendarConnector,
  createCalendarConnector,
  createGmailConnector,
  createStripeConnector,
  createWebhooksConnector,
  githubConnector,
  gmailConnector,
};
