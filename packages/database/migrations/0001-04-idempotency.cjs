'use strict';
// Idempotency-Key (T-025). Two tables for the same reason as the two audit logs: a key belongs to a company or, for calls without one, to an
// account, and a nullable org_id would need a policy with an exception. Calls without an account (sign-up, login) have no table: there is
// nobody a key could belong to.
const { NOW, TIME, USER, label, migration, policy, rls, tenantPolicy } = require('../config/migration.cjs');

// The key itself is not stored, it may be anything. request_hash: the same key with another request is a mistake of the client, not a replay.
// What a replay returns when no answer is stored is open (Q-54): the answer is nullable and independent of completed_at.
const columns = (table) => `
       key_hash bytea NOT NULL CONSTRAINT ${table}_key_hash_check CHECK (octet_length(key_hash) = 32),
       endpoint text NOT NULL CONSTRAINT ${table}_endpoint_check CHECK (${label('endpoint', 100)}),
       request_hash bytea NOT NULL CONSTRAINT ${table}_request_hash_check CHECK (octet_length(request_hash) = 32),
       response_status integer CONSTRAINT ${table}_response_status_check CHECK (response_status BETWEEN 100 AND 599),
       response_body jsonb CONSTRAINT ${table}_response_body_check CHECK (octet_length(response_body::text) <= 1048576),
       created_at ${NOW},
       completed_at ${TIME},
       expires_at ${TIME} NOT NULL,
       CONSTRAINT ${table}_completed_check CHECK ((completed_at IS NULL) = (response_status IS NULL)
         AND (response_body IS NULL OR completed_at IS NOT NULL))`;
const grants = (table, who) =>
  `GRANT SELECT, INSERT (${who}, key_hash, endpoint, request_hash, response_status, response_body, completed_at, expires_at),
       UPDATE (response_status, response_body, completed_at), DELETE ON public.${table} TO dozor_app;`;
const own = `user_id = ${USER}`;

module.exports = migration(__filename, {
  up: [
    // Unique per actor: two people of a company with the same key do not see each other's answers.
    `CREATE TABLE public.idempotency_keys (
       org_id uuid NOT NULL CONSTRAINT idempotency_keys_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE,
       actor_type text NOT NULL CONSTRAINT idempotency_keys_actor_type_check CHECK (actor_type IN ('user', 'token')),
       actor_id uuid NOT NULL,${columns('idempotency_keys')},
       CONSTRAINT idempotency_keys_pkey PRIMARY KEY (org_id, actor_type, actor_id, key_hash)
     );
     CREATE INDEX idempotency_keys_expires_idx ON public.idempotency_keys (expires_at);
     ${rls('idempotency_keys')}
     ${tenantPolicy('idempotency_keys')}
     ${grants('idempotency_keys', 'org_id, actor_type, actor_id')}`,

    `CREATE TABLE public.account_idempotency_keys (
       user_id uuid NOT NULL CONSTRAINT account_idempotency_keys_user_fkey REFERENCES public.users (id) ON DELETE CASCADE,${columns('account_idempotency_keys')},
       CONSTRAINT account_idempotency_keys_pkey PRIMARY KEY (user_id, key_hash)
     );
     CREATE INDEX account_idempotency_keys_expires_idx ON public.account_idempotency_keys (expires_at);
     ${rls('account_idempotency_keys')}
     ${policy('account_idempotency_keys', 'self', 'ALL', own, own)}
     ${grants('account_idempotency_keys', 'user_id')}`,
  ],
  down: ['DROP TABLE public.account_idempotency_keys, public.idempotency_keys;'],
});
