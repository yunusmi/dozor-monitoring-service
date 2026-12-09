import { defineFeature } from '../../app/public';
import { messages } from './messages';

export default defineFeature({
  id: 'auth',
  i18n: [messages],
  routes: [
    {
      id: 'auth.login',
      path: '/login',
      access: { kind: 'public' },
      layout: 'bare',
      title: messages.ref('loginTitle'),
      component: () => import('./LoginPage'),
    },
    {
      id: 'auth.signup',
      path: '/signup',
      access: { kind: 'public' },
      layout: 'bare',
      title: messages.ref('signupTitle'),
      component: () => import('./LoginPage'),
    },
    {
      id: 'auth.verifyEmail',
      path: '/verify-email',
      access: { kind: 'public' },
      layout: 'bare',
      title: messages.ref('verifyTitle'),
      component: () => import('./VerifyEmailPage'),
    },
    {
      id: 'auth.forgotPassword',
      path: '/forgot-password',
      access: { kind: 'public' },
      layout: 'bare',
      title: messages.ref('forgotTitle'),
      component: () => import('./ForgotPasswordPage'),
    },
    {
      id: 'auth.resetPassword',
      path: '/reset-password',
      access: { kind: 'public' },
      layout: 'bare',
      title: messages.ref('resetTitle'),
      component: () => import('./ResetPasswordPage'),
    },
    {
      id: 'auth.inviteAccept',
      path: '/invites/accept',
      access: { kind: 'public' },
      layout: 'bare',
      title: messages.ref('inviteTitle'),
      component: () => import('./InviteAcceptPage'),
    },
    {
      id: 'auth.oauthCallback',
      path: '/auth/oauth/$provider/callback',
      access: { kind: 'public' },
      layout: 'bare',
      title: messages.ref('oauthTitle'),
      component: () => import('./OAuthCallbackPage'),
    },
    {
      id: 'auth.security',
      path: '/settings/security',
      access: { kind: 'signed-in' },
      layout: 'shell',
      title: messages.ref('securityTitle'),
      component: () => import('./SecurityPage'),
    },
    {
      id: 'auth.sessions',
      path: '/settings/sessions',
      access: { kind: 'signed-in' },
      layout: 'shell',
      title: messages.ref('sessionsTitle'),
      component: () => import('./SessionsPage'),
    },
  ],
  // Not in the settings menu: the handoff menu has no entry for A3-A6 (X1 shows the sign-in method in the profile). Reached by the
  // commands below and by the links between the two pages.
  commands: [
    {
      id: 'auth.open-security',
      label: messages.ref('securityCommand'),
      keywords: messages.ref('securityKeywords'),
      action: { kind: 'navigate', to: '/settings/security' },
    },
    {
      id: 'auth.open-sessions',
      label: messages.ref('sessionsCommand'),
      keywords: messages.ref('sessionsKeywords'),
      action: { kind: 'navigate', to: '/settings/sessions' },
    },
  ],
});
