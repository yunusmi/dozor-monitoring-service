// The only file of this feature that imports @dozor/contracts. Everything else imports from here.
import { toClient } from '@dozor/contracts/common';
import { Me, PairingCode, UserRule } from '@dozor/contracts/me';

export const CLIENT_ME = toClient(Me);
export const CLIENT_RULE = toClient(UserRule('res'));
export const CLIENT_PAIRING = toClient(PairingCode);
