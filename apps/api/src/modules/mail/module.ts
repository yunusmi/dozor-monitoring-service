// The SMTP mailer of the process (T-251, mailer.ts): one provider SMTP_MAILER, made once and closed at shutdown. The sign-in core
// (auth/module.ts -> auth/core.ts) and the public module (public/module.ts) import THIS module class, so Nest makes one instance for both;
// it is also discovered here, which adds nothing (the same class). Tests define their own (defineMailModule) or pass their own senders.
import type { Type } from '@nestjs/common';
import type { ApiModuleDefinition } from '../../app/index.ts';
import { authSettingsFromEnv } from '../auth/settings.ts';
import { defineMailModule } from './mailer.ts';

/** The mail module of the process: SMTP_URL and MAIL_FROM of the sign-in settings (auth/settings.ts). */
export const processMail: Type<unknown> = defineMailModule(authSettingsFromEnv(process.env).smtp);

export const apiModule: ApiModuleDefinition = { name: 'mail', module: processMail };
