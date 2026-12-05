// Push actions (T-054): the `action_token` authenticator. A one-time token of a push acts on its incident as its member, once;
// the incident routes that accept it (ack, escalate, snooze) live in the incidents module. See README.md.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { ActionTokenAuthenticator } from './authenticator.ts';

@Module({ providers: [ActionTokenAuthenticator], exports: [ActionTokenAuthenticator] })
class PushModule {}

export const apiModule: ApiModuleDefinition = { name: 'push', module: PushModule, authenticators: [ActionTokenAuthenticator] };
