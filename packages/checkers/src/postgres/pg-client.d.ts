// @types/pg does not describe pg/lib/client. No import or export at the top level: this is a declaration of the module, and a
// module of its own could not declare another one that has no types.
declare module 'pg/lib/client.js' {
  import type { Client as PgClient } from 'pg';

  const Client: typeof PgClient;
  export default Client;
}
