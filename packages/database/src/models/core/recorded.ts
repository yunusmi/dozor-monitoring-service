// What the catalog and the migrations looked like when they were reviewed (config/record.mjs). Compared, never computed.
import type { Recorded } from '../../client/area.ts';

export const recorded: Recorded = {
  "policies": {
    "account_audit_log.self_append": {
      "using": null,
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "account_audit_log.self_read": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": null
    },
    "account_idempotency_keys.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "agents.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "agents.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "api_tokens.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "api_tokens.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "audit_log.tenant_append": {
      "using": null,
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "audit_log.tenant_read": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": null
    },
    "backup_codes.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "checks.lookup_hash": {
      "using": "(heartbeat_token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "checks.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "domain_verifications.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "email_codes.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "environments.own_read": {
      "using": "((( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\") IS NULL) AND (EXISTS ( SELECT 1\n   FROM memberships m\n  WHERE ((m.org_id = environments.org_id) AND (m.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")) AND ((m.scope_kind = 'all'::text) OR (environments.id = ANY (m.env_scope)))))))",
      "check": null
    },
    "environments.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "idempotency_keys.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "invites.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "invites.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "memberships.own_read": {
      "using": "((( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\") IS NULL) AND (user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")))",
      "check": null
    },
    "memberships.tenant_delete": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": null
    },
    "memberships.tenant_join": {
      "using": null,
      "check": "((org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\")) AND (user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\")))"
    },
    "memberships.tenant_read": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": null
    },
    "memberships.tenant_update": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "org_settings.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "orgs.own_read": {
      "using": "((( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\") IS NULL) AND (EXISTS ( SELECT 1\n   FROM memberships m\n  WHERE ((m.org_id = orgs.id) AND (m.user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))))))",
      "check": null
    },
    "orgs.tenant": {
      "using": "(id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "pairing_codes.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "pairing_codes.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "password_reset_tokens.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "password_reset_tokens.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "refresh_tokens.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "refresh_tokens.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "secret_values.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "secrets.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "service_deps.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "service_envs.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "services.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "sessions.lookup_hash": {
      "using": "(token_hash = ( SELECT decode(NULLIF(current_setting('app.lookup_hash'::text, true), ''::text), 'hex'::text) AS decode))",
      "check": null
    },
    "sessions.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "user_credentials.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "user_notification_settings.tenant": {
      "using": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "user_identities.lookup_identity": {
      "using": "(((provider || ':'::text) || subject) = ( SELECT NULLIF(current_setting('app.lookup_identity'::text, true), ''::text) AS \"nullif\"))",
      "check": null
    },
    "user_identities.self": {
      "using": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(user_id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    },
    "users.lookup_email": {
      "using": "(email = ( SELECT (NULLIF(current_setting('app.lookup_email'::text, true), ''::text))::citext AS \"nullif\"))",
      "check": null
    },
    "users.member_read": {
      "using": "(EXISTS ( SELECT 1\n   FROM memberships m\n  WHERE ((m.user_id = users.id) AND (m.org_id = ( SELECT (NULLIF(current_setting('app.org_id'::text, true), ''::text))::uuid AS \"nullif\")))))",
      "check": null
    },
    "users.self": {
      "using": "(id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))",
      "check": "(id = ( SELECT (NULLIF(current_setting('app.user_id'::text, true), ''::text))::uuid AS \"nullif\"))"
    }
  },
  "functions": {
    "public.audit_log_delete_expired_only()": "d654768e69c6fd51adf41abc0b831462562ab93dda06bf6a8cb8446c43252467",
    "public.check_check_refs()": "07856de27e64f7a254b471128f8aec11b90c6e429b513c6ece6aa4d532041627",
    "public.check_env_refs()": "a4537597f474a4d65e2a9671c1fd494692355599bb1e6cebc172ee03073f4b69",
    "public.check_secret_refs()": "7a46af7544a39497135efa504827ca168ed666b0290eba5578727cef7e3f77c7",
    "public.check_service_env_address()": "0bf9e5512e9bc4d6d130fe839cb07181c648fa4bca7787c37f216c19fbc9c054",
    "public.deploys_delete_archived_only()": "8b26358ad0cf9df862aaa5ab899e61a7bc73076e92ea573d3251a344ee5d2f6b",
    "public.idempotency_delete_expired_only()": "7ed305a3a7843ba7a5d4c2568c9c0f7d4d7b11165a6f9aca56c441b3bdbd817e",
    "public.token_delete_ended_only()": "350cde98ecb18aae09b097a09c8cc7753b31ef4e596fa1e74748de00b3e47857",
    "public.touch_updated_at()": "37fd96382d9b90058484b01ab838e8abfcb66717075a1a0d8400cac7632f06ca"
  },
  "triggers": {
    "account_idempotency_keys.account_idempotency_keys_delete_expired_only": "CREATE TRIGGER account_idempotency_keys_delete_expired_only BEFORE DELETE ON public.account_idempotency_keys FOR EACH ROW WHEN ((old.expires_at >= now())) EXECUTE FUNCTION idempotency_delete_expired_only()",
    "agents.agents_env_refs": "CREATE TRIGGER agents_env_refs BEFORE INSERT OR UPDATE OF env_ids, org_id ON public.agents FOR EACH ROW EXECUTE FUNCTION check_env_refs('env_ids')",
    "api_tokens.api_tokens_env_refs": "CREATE TRIGGER api_tokens_env_refs BEFORE INSERT OR UPDATE OF env_scope, org_id ON public.api_tokens FOR EACH ROW EXECUTE FUNCTION check_env_refs('env_scope')",
    "audit_log.audit_log_delete_expired_only": "CREATE TRIGGER audit_log_delete_expired_only BEFORE DELETE ON public.audit_log FOR EACH ROW WHEN (((old.at >= (now() - '365 days'::interval)) OR ((old.object_type = 'service_dep'::text) AND (old.action = 'agents.trafficDep'::text)))) EXECUTE FUNCTION audit_log_delete_expired_only()",
    "checks.checks_refs": "CREATE TRIGGER checks_refs BEFORE INSERT OR UPDATE OF org_id, service_id, kind, env_ids, run_from ON public.checks FOR EACH ROW EXECUTE FUNCTION check_check_refs()",
    "checks.checks_touch": "CREATE TRIGGER checks_touch BEFORE UPDATE ON public.checks FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "deploys.deploys_delete_archived_only": "CREATE TRIGGER deploys_delete_archived_only BEFORE DELETE ON public.deploys FOR EACH ROW EXECUTE FUNCTION deploys_delete_archived_only()",
    "email_codes.email_codes_delete_ended_only": "CREATE TRIGGER email_codes_delete_ended_only BEFORE DELETE ON public.email_codes FOR EACH ROW WHEN ((LEAST(old.expires_at, old.consumed_at) >= (now() - '90 days'::interval))) EXECUTE FUNCTION token_delete_ended_only()",
    "idempotency_keys.idempotency_keys_delete_expired_only": "CREATE TRIGGER idempotency_keys_delete_expired_only BEFORE DELETE ON public.idempotency_keys FOR EACH ROW WHEN ((old.expires_at >= now())) EXECUTE FUNCTION idempotency_delete_expired_only()",
    "invites.invites_env_refs": "CREATE TRIGGER invites_env_refs BEFORE INSERT OR UPDATE OF env_scope, org_id ON public.invites FOR EACH ROW EXECUTE FUNCTION check_env_refs('env_scope')",
    "memberships.memberships_env_refs": "CREATE TRIGGER memberships_env_refs BEFORE INSERT OR UPDATE OF env_scope, org_id ON public.memberships FOR EACH ROW EXECUTE FUNCTION check_env_refs('env_scope')",
    "org_settings.org_settings_touch": "CREATE TRIGGER org_settings_touch BEFORE UPDATE ON public.org_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "orgs.orgs_touch": "CREATE TRIGGER orgs_touch BEFORE UPDATE ON public.orgs FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "pairing_codes.pairing_codes_delete_ended_only": "CREATE TRIGGER pairing_codes_delete_ended_only BEFORE DELETE ON public.pairing_codes FOR EACH ROW WHEN ((LEAST(old.expires_at, old.used_at) >= (now() - '90 days'::interval))) EXECUTE FUNCTION token_delete_ended_only()",
    "password_reset_tokens.password_reset_tokens_delete_ended_only": "CREATE TRIGGER password_reset_tokens_delete_ended_only BEFORE DELETE ON public.password_reset_tokens FOR EACH ROW WHEN ((LEAST(old.expires_at, old.used_at) >= (now() - '90 days'::interval))) EXECUTE FUNCTION token_delete_ended_only()",
    "refresh_tokens.refresh_tokens_delete_ended_only": "CREATE TRIGGER refresh_tokens_delete_ended_only BEFORE DELETE ON public.refresh_tokens FOR EACH ROW WHEN ((LEAST(old.expires_at, old.revoked_at) >= (now() - '90 days'::interval))) EXECUTE FUNCTION token_delete_ended_only()",
    "secret_values.secret_values_touch": "CREATE TRIGGER secret_values_touch BEFORE UPDATE OF value_enc ON public.secret_values FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "secrets.secrets_refs": "CREATE TRIGGER secrets_refs BEFORE INSERT OR UPDATE OF org_id, used_by ON public.secrets FOR EACH ROW EXECUTE FUNCTION check_secret_refs()",
    "secrets.secrets_touch": "CREATE TRIGGER secrets_touch BEFORE UPDATE ON public.secrets FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "service_envs.service_envs_address": "CREATE TRIGGER service_envs_address BEFORE INSERT OR UPDATE OF org_id, service_id, env_id, address_via ON public.service_envs FOR EACH ROW EXECUTE FUNCTION check_service_env_address()",
    "sessions.sessions_delete_ended_only": "CREATE TRIGGER sessions_delete_ended_only BEFORE DELETE ON public.sessions FOR EACH ROW WHEN ((LEAST(old.expires_at, old.revoked_at) >= (now() - '90 days'::interval))) EXECUTE FUNCTION token_delete_ended_only()",
    "user_credentials.user_credentials_touch": "CREATE TRIGGER user_credentials_touch BEFORE UPDATE ON public.user_credentials FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "user_notification_settings.user_notification_settings_touch": "CREATE TRIGGER user_notification_settings_touch BEFORE UPDATE ON public.user_notification_settings FOR EACH ROW EXECUTE FUNCTION touch_updated_at()",
    "users.users_touch": "CREATE TRIGGER users_touch BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION touch_updated_at()"
  },
  "views": {}
};

export const migrations: Readonly<Record<string, string>> = {
  "0001-01-identity.cjs": "45dff299922be00c6a71819f76fe0b5e2bd743ba1d28cbfb6fc02b86021c7ac7",
  "0001-02-company.cjs": "1c64871d8f809fb030e92227f79813894d31762c366d30bf1025963e66c3d6cf",
  "0001-03-services.cjs": "c4c036cf30db9814a5c3e2bc24ce1a3fdd14f9f7291421039bade1e0cd11e530",
  "0001-04-idempotency.cjs": "92e23e90c54419a65bff4e81f9db88ae0a11ec20651a1f4d78fbb3d7078757ce",
  "0003-03-secret-values-not-after.cjs": "ef4ee65325f3007adbbced986cd933034d0378ab05b33706627bc207720df689",
  "0003-95-archived-env-scopes.cjs": "d394449470d980c5bcdd1da47fc4466bdb7a25a8bab3b5910de7060272d386f1",
  "0003-99-audit-sources.cjs": "6add7dc3c8599d14c52bfb9828b2805fdf5213870d4c0c265ceb36bf70b855bb",
  "0004-06-idempotency-janitor.cjs": "71be0aafce87de24790ad29a1c37e5052b6a34ee2885e70985c344754576bb11",
  "0004-08-history-deleted-checks-idx.cjs": "a92c7d4572ea40e39c640b80ebbd4cd280f30be676f369c45d2e7e91ba9e24ba",
  "0004-11-invite-teams.cjs": "e45fbddc412bfdb8476bb2a085169603438ee68079a95b8b1e7a1e4dde390502",
  "0004-13-check-cloud-pause.cjs": "d48908079a965fd3789933272879ed379c2f81ad32072d552934d360563c5ab0",
  "0004-14-environments-own-read.cjs": "2012eb0ce5573a0372ad48d48225096b949e7b104da56beb4336c710e5d80289",
  "0004-17-user-notification-settings.cjs": "891d6a9c6a44bf7c5962f7e4721677b0fc27a0e5f96d8fab9f6965932ea12034",
  "0004-19-retention-grants.cjs": "780f2ec2ffb3ce923fa28cf35f0ea46ed8f74fd344e59c4fb2dcec9ee2f020ad"
};
