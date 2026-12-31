# Operators of the installation (T-198; Q-24)

Operators sign in to the operator API (`/api/admin/v1/`, the panel apps/admin) with `Authorization: Bearer dz_op_...`. The credential
is made by this command only; the database keeps its SHA-256, the command prints it ONCE. The API never issues, rotates or disables
operators. Every command writes `operator_audit_log` in the same transaction, in the name of the acting operator.

```sh
# on a machine with the source tree and access to the database
export DATABASE_OPERATOR_URL=postgresql://dozor_operator:...@host:5432/dozor   # DATABASE_CA_FILE as for the API
pnpm --filter @dozor/api exec tsx src/modules/admin/cli/main.ts issue --name "First operator"   # only while there is no operator

read -rsp 'Operator key: ' DOZOR_OPERATOR_CREDENTIAL  # Bash
export DOZOR_OPERATOR_CREDENTIAL    # the credential of an enabled operator: the actor of every further command
pnpm --filter @dozor/api exec tsx src/modules/admin/cli/main.ts issue --name "Second operator"
pnpm --filter @dozor/api exec tsx src/modules/admin/cli/main.ts rotate --id <operator uuid>    # new credential, the old one stops at once
pnpm --filter @dozor/api exec tsx src/modules/admin/cli/main.ts disable --id <operator uuid>   # for good; not the last enabled one
pnpm --filter @dozor/api exec tsx src/modules/admin/cli/main.ts list
unset DOZOR_OPERATOR_CREDENTIAL
```

Exit codes: 0 done, 1 refused by the registry (the reason on stderr), 2 usage. Arguments are never echoed. Keep the printed credential
in a password manager; do not paste it into a shell history (read it into the variable instead).

Two first issues at the same moment can both succeed (the role cannot lock the table): `list` and `disable` the extra one.

The production API image ships `node dist/operator.cjs`. See [private setup, SSH access and CLI usage](../../infra/prod/operator/README.md).
