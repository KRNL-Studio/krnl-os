import type { Connector } from '../sdk.js';
import { burnAlertsConnector } from './burn-alerts.js';
import { githubConnector } from './github.js';
import { createWebhooksConnector } from './webhooks.js';

/** Builds a connector from its configuration: most are fixed, some (webhooks) depend on it. */
export interface ConnectorFactory {
  id: string;
  create(rawConfig: unknown): Connector<any>;
}

export const builtinConnectors: readonly ConnectorFactory[] = Object.freeze([
  { id: githubConnector.id, create: () => githubConnector },
  { id: 'webhooks', create: (raw: unknown) => createWebhooksConnector(raw) },
  { id: burnAlertsConnector.id, create: () => burnAlertsConnector },
]);

export { burnAlertsConnector, githubConnector, createWebhooksConnector };
