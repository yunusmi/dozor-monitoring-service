// AI of the API (T-082, Q-13): the providers of the two regions from the environment (ANTHROPIC_API_KEY, YANDEX_GPT_API_KEY,
// YANDEX_GPT_FOLDER_ID, ...: AI_ENV of @dozor/contracts/incidents/ai), global, injected by the incidents module for the postmortem draft
// and the AI state of `Incident.ai_summary`. Without keys a region has no provider and its AI is off. See README.md.
import { Global, Inject, Module, type OnModuleInit, type Type } from '@nestjs/common';
import { type AiProviders, type AiSettings, aiSettingsFromEnv, createProviders, type FetchLike, globalFetch } from '@dozor/contracts/incidents/ai';
import { type ApiModuleDefinition, LOGGER, type Logger } from '../../app/index.ts';
import { AI_PROVIDERS } from './providers.ts';

const AI_SETTINGS = Symbol('dozor.ai.settings');

/** Says once at start which regions have AI and which variables were ignored (names only, never a value). */
class AiStartNote implements OnModuleInit {
  constructor(
    @Inject(AI_SETTINGS) private readonly settings: AiSettings,
    @Inject(LOGGER) private readonly logger: Logger,
  ) {}

  onModuleInit(): void {
    const regions = { ru: this.settings.ru?.kind ?? 'off', eu: this.settings.eu?.kind ?? 'off' };
    if (this.settings.problems.length > 0) this.logger.warn('ai.settings_ignored', { variables: [...this.settings.problems], regions });
  }
}

/** The module for a set of settings (tests pass their own, with a fake provider or a stubbed fetch). */
export function defineAiModule(settings: AiSettings, fetchFn: FetchLike = globalFetch): Type<unknown> {
  class AiModule {}
  Global()(AiModule);
  Module({
    providers: [
      { provide: AI_SETTINGS, useValue: settings },
      { provide: AI_PROVIDERS, useValue: createProviders(settings, fetchFn) satisfies AiProviders },
      AiStartNote,
    ],
    exports: [AI_PROVIDERS],
  })(AiModule);
  return AiModule;
}

export const apiModule: ApiModuleDefinition = { name: 'ai', module: defineAiModule(aiSettingsFromEnv(process.env)) };
