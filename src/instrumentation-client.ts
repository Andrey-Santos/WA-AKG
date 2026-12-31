import * as Sentry from "@sentry/nextjs";

// Error tracking for any Sentry-compatible server. Disabled without a DSN.
Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
  tracesSampleRate: 0,
  // Errors only: no session ping on every page view.
  integrations: (defaults) => defaults.filter(({ name }) => name !== "BrowserSession"),
});

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
