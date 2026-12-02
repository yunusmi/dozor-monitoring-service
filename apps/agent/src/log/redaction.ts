// The redaction of packages/crypto, the one place the agent takes it from.
// @dozor/crypto is not yet a dependency in apps/agent/package.json (outside the owns of T-071), so it is imported by its path in
// the workspace; esbuild bundles it like the other workspace sources. Follow-up for the orchestrator: add
// "@dozor/crypto": "workspace:*" to apps/agent/package.json and import '@dozor/crypto/redact' here instead.
export { REDACTED, Secret, createRedactor, redact, redactText } from '../../../../packages/crypto/src/redact/index.ts';
