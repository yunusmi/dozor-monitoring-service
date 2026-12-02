// The JavaScript client of pg, imported directly. The main entry of pg reads NODE_PG_FORCE_NATIVE at import and would give out
// pg-native instead: libpq opens its own socket, so the framing guard, the approved address and the deadline would be bypassed.
// The reference (and not only the tsconfig of this package) brings the declaration along into the programs of the apps that
// compile this source.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="./pg-client.d.ts" />
import Client from 'pg/lib/client.js';

export { Client };
