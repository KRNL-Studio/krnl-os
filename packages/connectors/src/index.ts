// @krnl/connectors — the sidecar runtime. Connector authors only need `@krnl/connectors/sdk`.

export * from './sdk.js';
export { Sidecar, type SidecarOptions } from './runtime/sidecar.js';
export { loadConfig, saveConfig, parseConfig, WORKSPACE_KEY_REF, type SidecarConfig, type ConnectorEntry } from './runtime/config.js';
export { Vault, VaultError, deriveVaultKey, VAULT_INFO } from './runtime/vault.js';
export {
  envKeyProvider,
  fileKeyProvider,
  keychainKeyProvider,
  memoryKeychain,
  resolveKeyProvider,
  type KeyProvider,
  type KeychainBackend,
} from './runtime/keys.js';
export { Redactor, REDACTED, createLogger, type Logger, type LogSink } from './runtime/redact.js';
export { createEgressFetch, EgressError, hostAllowed, isBlockedAddress, pinnedFetch, guardedLookup, directAgents, systemResolver, type Resolver } from './runtime/egress.js';
export { StateStore, SCHEMA_VERSION, EVENT_LEASE_MS, type StreamRun, type SpooledEvent } from './runtime/state.js';
export { KrnlClient, KrnlError } from './runtime/krnl-client.js';
export {
  KrnlSinks,
  resolveBindings,
  resolveInstall,
  keyOf,
  missingTargets,
  REQUIRED_TARGETS,
  checkRowsAck,
  checkPostAck,
  ownedPropertyIds,
  parseSchema,
  columnOf,
  propertyOf,
  expectByIds,
  TEMPLATE_PROPERTY_IDS,
  TEMPLATE_REFS,
  columnType,
  defuseMentions,
  targetOf,
  AckError,
  SchemaError,
  SYNC_KEY,
  USER_OWNED,
  BURN_TRACKER_TEMPLATE,
  type Bindings,
  type AdoptedProperties,
} from './runtime/sinks.js';
export { Runner, SecretAccessError, type RunResult, type LoadedConnector, type Faults } from './runtime/context.js';
export { Scheduler, type ScheduledStream, type SchedulerOptions } from './runtime/scheduler.js';
export { ManualClock, systemClock, type Clock } from './runtime/clock.js';
export { createWebhookServer, createAdminServer, bearerMatches, isLoopbackRequest, MAX_WEBHOOK_BODY } from './runtime/webhook-server.js';
export { durationMs } from './runtime/duration.js';
export {
  builtinConnectors,
  githubConnector,
  burnAlertsConnector,
  createWebhooksConnector,
  gmailConnector,
  createGmailConnector,
  calendarConnector,
  createCalendarConnector,
  createStripeConnector,
  type ConnectorFactory,
} from './connectors/index.js';
export { parseGmailConfig, planWrites, matchSubscription, type GmailConfig } from './connectors/gmail.js';
export { parseReceipt, stripHtml, type ParsedReceipt, type EmailInput } from './connectors/gmail-parsers.js';
export { parseCalendarConfig, renewalEventId, type CalendarConfig } from './connectors/calendar.js';
export { parseStripeConfig, verifyStripeSignature, toMajor, type StripeConfig } from './connectors/stripe.js';
export {
  startGooglePkceFlow,
  GoogleTokenSource,
  GoogleOAuthError,
  GOOGLE_SCOPES,
  GOOGLE_SECRETS,
  type PkceFlowOptions,
  type PkceFlowResult,
} from './runtime/google-oauth.js';
export { main as cli } from './cli.js';
