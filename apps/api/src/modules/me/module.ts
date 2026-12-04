// The own account (T-030): profile, sessions, password, second factor, pairing code of the mobile app. The services come from the
// sign-in module (`authCore`), the same instances.
import { Module, type Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { authCore } from '../auth/module.ts';
import { MeController } from './me.controller.ts';

export function defineMeModule(core: Type<unknown>): ApiModuleDefinition {
  class MeModule {}
  Module({ imports: [core], controllers: [MeController] })(MeModule);
  return { name: 'me', module: MeModule };
}

export const apiModule: ApiModuleDefinition = defineMeModule(authCore);
