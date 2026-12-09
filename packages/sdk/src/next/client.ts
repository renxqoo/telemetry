'use client';

import { createElement, type ReactNode } from 'react';
import { createBrowserClient, createBrowserTelemetry, telemetry } from '../browser.js';
import { captureAdapted } from '../adapters.js';
import {
  TelemetryErrorBoundary,
  TelemetryProvider as BaseTelemetryProvider,
  useTelemetry,
} from '../react.js';
import type { BrowserClient, BrowserOptions, CaptureContext } from '../types.js';

export { TelemetryErrorBoundary, useTelemetry };
export { createBrowserClient, createBrowserTelemetry, telemetry };
export type {
  BrowserClient,
  BrowserIdentity,
  BrowserOptions,
  BrowserPersistence,
  CaptureContext,
  CaptureEvent,
  DebugMode,
  DefaultTelemetry,
  ResetOptions,
  SuperProperties,
  SuperPropertyValue,
  TrackProperties,
} from '../types.js';

export function initializeNextClient(options: BrowserOptions): BrowserClient {
  return createBrowserClient({ ...options, captureGlobalErrors: true });
}

export function initNextTelemetry(options: BrowserOptions): BrowserClient {
  return telemetry.init({
    autoPageView: true,
    autoPageLeave: true,
    offlineQueue: true,
    captureGlobalErrors: true,
    ...options,
  });
}

export interface NextTelemetryProviderProps extends Partial<BrowserOptions> {
  client?: BrowserClient;
  children?: ReactNode;
  fallback?: ReactNode;
  errorContext?: CaptureContext;
  resetKey?: string | number;
}

export function TelemetryProvider(props: NextTelemetryProviderProps): ReactNode {
  const { client, children, fallback, errorContext, resetKey, ...options } = props;
  const hasOptions = Boolean(options.dsn || options.endpoint || options.endpoints?.length);
  return createElement(
    BaseTelemetryProvider,
    {
      client,
      initialize: hasOptions ? () => initNextTelemetry(options as BrowserOptions) : undefined,
      fallback,
      errorContext,
      resetKey,
    },
    children,
  );
}

export function captureHandledResult(
  client: BrowserClient,
  error: unknown,
  context?: CaptureContext,
): string | null {
  const target = client === telemetry ? telemetry.getClient() : client;
  return target ? captureAdapted(target, error, context, 'handled_result', true) : null;
}
