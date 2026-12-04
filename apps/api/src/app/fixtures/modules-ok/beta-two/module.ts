// Fixture of modules.test.ts: a second module, discovered without being listed anywhere.
import { Module } from '@nestjs/common';

@Module({})
class BetaModule {}

export const apiModule = { name: 'beta-two', module: BetaModule };
