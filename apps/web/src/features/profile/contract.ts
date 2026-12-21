// The only file of this feature that imports @dozor/contracts. Everything else imports from here.
import { toClient } from '@dozor/contracts/common';
import { Device, Me, PairingCode, PERSONAL_RULE_LIMITS, TelegramLink, UserRule } from '@dozor/contracts/me';

export const CLIENT_ME = toClient(Me);
export const CLIENT_RULE = toClient(UserRule('res'));
export const CLIENT_PAIRING = toClient(PairingCode);
export const CLIENT_DEVICE = toClient(Device);
export const CLIENT_TELEGRAM_LINK = toClient(TelegramLink);
export { PERSONAL_RULE_LIMITS };
