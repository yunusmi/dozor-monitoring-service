// Test code. CA secrets that are not certificates. (A certificate that parses but carries a wrong signature is a certificate:
// it is found when the server is verified, as tls_verify_failed.) The armour is put together so that no line here looks like a certificate.
import { testPki } from './pki.ts';

const DASHES = '-'.repeat(5);

export function brokenCaSecrets(): readonly (readonly [string, string])[] {
  const ca = testPki().ca;
  const body = ca.split('\n').slice(1, -2).join('\n');
  const armour = (text: string): string => `${DASHES}BEGIN CERTIFICATE${DASHES}\n${text}\n${DASHES}END CERTIFICATE${DASHES}\n`;
  return [
    ['no certificate at all', 'this is not a certificate'],
    ['a certificate cut in half', armour(body.slice(0, body.length >> 1))],
    ['base64 that is no DER', armour('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')],
    ['a body that is no base64', armour('this is #not# base64 at all!')],
    ['a certificate without its end', ca.split('\n').slice(0, -2).join('\n')],
    ['text in front of a valid one', `issued by our team\n${ca}`],
    ['text after a valid one', `${ca}trailing words\n`],
    ['a broken one after a valid one', `${ca}${armour('AAAA')}`],
    ['another kind of PEM block', `${DASHES}BEGIN PUBLIC KEY${DASHES}\n${body}\n${DASHES}END PUBLIC KEY${DASHES}\n`],
  ];
}
