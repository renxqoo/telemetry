'use client';

import {
  Component,
  createContext,
  useContext,
  useState,
  useLayoutEffect,
  useRef,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import type { createPageAnalytics } from './browser/analytics.js';
import { captureAdapted, type AdaptableTelemetryClient } from './adapters.js';
import { getDefaultBrowserClient } from './singleton.js';
import type { BrowserClient, CaptureContext } from './types.js';

type PageTracker = Pick<
  ReturnType<typeof createPageAnalytics>,
  'observe' | 'pause' | 'stop' | 'replay' | 'visit'
>;

interface PageState {
  locale: string;
  pathname: string;
  ready: boolean;
  userId?: string;
  revision?: string | number;
  transition?: 'login' | 'logout';
  replay?: () => boolean;
}

export function usePageAnalytics(
  tracker: PageTracker,
  { locale, pathname, ready, userId, revision, transition, replay }: PageState,
) {
  const previous = useRef<Pick<PageState, 'revision' | 'userId'> | null>(null);
  useLayoutEffect(
    () => () => {
      previous.current = null;
      tracker.stop();
    },
    [tracker],
  );
  useLayoutEffect(() => {
    if (!ready) {
      tracker.pause('restoring');
      return;
    }
    const prior = previous.current;
    const changed = prior && prior.revision !== revision;
    tracker.visit(locale, pathname, userId, changed ? transition : undefined);
    previous.current = { revision, userId };
    tracker.observe();
  }, [tracker, locale, pathname, ready, userId, revision, transition]);
  useLayoutEffect(() => {
    if (ready && replay)
      return tracker.replay(() => previous.current?.userId === userId && replay());
  }, [tracker, ready, userId, replay]);
}

export const TelemetryReactContext = createContext<BrowserClient | null>(null);

export function useTelemetry(): BrowserClient | null {
  const fromContext = useContext(TelemetryReactContext);
  return fromContext ?? getDefaultBrowserClient();
}

export interface TelemetryErrorBoundaryProps {
  client?: AdaptableTelemetryClient;
  children?: ReactNode;
  fallback: ReactNode;
  context?: CaptureContext;
  resetKey?: string | number;
}

export class TelemetryErrorBoundary extends Component<
  TelemetryErrorBoundaryProps,
  { failed: boolean }
> {
  static contextType = TelemetryReactContext;
  declare context: BrowserClient | null;
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, _info: ErrorInfo): void {
    const target = this.props.client ?? this.context ?? getDefaultBrowserClient();
    if (target) captureAdapted(target, error, this.props.context, 'react_boundary', false);
  }

  componentDidUpdate(previous: TelemetryErrorBoundaryProps): void {
    if (previous.resetKey !== this.props.resetKey && this.state.failed)
      this.setState({ failed: false });
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export interface ReactTelemetryProviderProps {
  client?: BrowserClient;
  initialize?: () => BrowserClient | null;
  children?: ReactNode;
  fallback?: ReactNode;
  errorContext?: CaptureContext;
  resetKey?: string | number;
}

export function TelemetryProvider({
  client: providedClient,
  initialize,
  children,
  fallback,
  errorContext,
  resetKey,
}: ReactTelemetryProviderProps): ReactNode {
  const [initializedClient] = useState<BrowserClient | null>(() => {
    if (providedClient) return providedClient;
    if (typeof window === 'undefined') return null;
    return initialize ? initialize() : getDefaultBrowserClient();
  });
  const activeClient = providedClient ?? initializedClient;
  const content =
    fallback !== undefined ? (
      <TelemetryErrorBoundary
        client={activeClient ?? undefined}
        fallback={fallback}
        context={errorContext}
        resetKey={resetKey}
      >
        {children}
      </TelemetryErrorBoundary>
    ) : (
      children
    );
  return (
    <TelemetryReactContext.Provider value={activeClient}>{content}</TelemetryReactContext.Provider>
  );
}
