// Search of X6 (the ⌘K palette and the /search page, T-393): GET /search. It reads services, incidents, checks and schedules with the
// stores of their modules. See README.md.
import { Module } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { SearchController } from './search.controller.ts';

@Module({ controllers: [SearchController] })
class SearchModule {}

export const apiModule: ApiModuleDefinition = { name: 'search', module: SearchModule };
