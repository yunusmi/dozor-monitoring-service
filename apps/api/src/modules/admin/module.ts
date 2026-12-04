// The operator side of Dozor (T-086, Q4 health, Q5 super-admin). No routes yet: what blocks them is in README.md. The rules are here
// already and tested: the operator principal (operator.ts), suspicious sign-ups (abuse.ts), the health of the installation (health.ts).
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';

@Module({})
class AdminModule {}

export const apiModule: ApiModuleDefinition = { name: 'admin', module: AdminModule };
