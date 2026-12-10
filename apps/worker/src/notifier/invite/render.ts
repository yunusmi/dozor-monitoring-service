// Text of the letter of an invite (moved from the API with T-251): Russian first, English for `en`. The company name goes into the body
// only (never a header). The token is shown in the link only; without PUBLIC_URL the letter carries the invite code itself.

export type InviteLocale = 'ru' | 'en';

export interface InviteLetterFacts {
  /** The name of the company as its admins wrote it. */
  readonly orgName: string;
  readonly expiresAtMs: number;
  readonly locale: InviteLocale;
  /** Decrypted at send time, never logged, never stored. */
  readonly token: string;
}

/**
 * The link the web app opens (`/invites/accept#token=`, apps/web auth feature); the token sits in the fragment: it never reaches a server
 * request line, Referer or access log. Null without PUBLIC_URL.
 */
export function inviteLink(publicUrl: string | null, token: string): string | null {
  return publicUrl === null ? null : `${publicUrl}/invites/accept#token=${encodeURIComponent(token)}`;
}

export function renderInviteMail(letter: InviteLetterFacts, publicUrl: string | null): { subject: string; text: string } {
  const ru = letter.locale === 'ru';
  const { token } = letter;
  const link = inviteLink(publicUrl, token) ?? (ru ? `Код приглашения: ${token}` : `Invite code: ${token}`);
  const until = new Date(letter.expiresAtMs).toISOString().slice(0, 10);
  return ru
    ? {
        subject: 'Приглашение в Dozor',
        text: `Вас пригласили в компанию «${letter.orgName}» в Dozor. Чтобы принять приглашение, откройте ссылку (действует до ${until}):\n${link}\n\nЕсли вы не ждали приглашения, просто удалите это письмо.`,
      }
    : {
        subject: 'Invitation to Dozor',
        text: `You have been invited to the company "${letter.orgName}" at Dozor. To accept, open the link (valid until ${until}):\n${link}\n\nIf you did not expect an invitation, ignore this email.`,
      };
}
