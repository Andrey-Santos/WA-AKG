import * as Sentry from "@sentry/nextjs";

// Error tracking for any Sentry-compatible server. Disabled without a DSN.
export function register() {
  Sentry.init({ dsn: process.env.NEXT_PUBLIC_SENTRY_DSN, tracesSampleRate: 0 });
}

export const onRequestError = Sentry.captureRequestError;
