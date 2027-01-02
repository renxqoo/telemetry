import type { BrowserIdentity } from '../types.js';
import type { captureSource } from './attribution.js';
import { createPageLifecycle, type PageTransition } from './page-lifecycle.js';
import { navigation, type Source } from './navigation.js';
import {
  clickTarget,
  controlTarget,
  controlDescription,
  gestures,
  inactive,
  listener,
  type resolveLink,
} from './gestures.js';
import { createExposureHistory, observeExposure } from './exposure.js';

type Page = { page_type: string; page_path: string; page_view_id: string; locale: string } & Record<
  string,
  string
>;
export interface Visit {
  page: Page;
  snapshot?: { identity: BrowserIdentity; source: ReturnType<typeof captureSource> };
  userId?: string;
  deviceId: string | null;
}

type Fields = Record<string, string | number>;
type Write = (name: string, fields: Fields, id?: string) => void;
type ControlTarget = { path: string | null; fragment: boolean; position: number };
type Control = {
  tag: string;
  region: string;
  element_id: string;
  position?: number;
};
interface ExposureEvent {
  name: string;
  fields?: Fields;
  anyHeight?: boolean;
  oncePerPage?: boolean;
}

export interface JourneyClick {
  element: Element;
  event: MouseEvent;
  link: ReturnType<typeof resolveLink>;
  pageType: string;
}

export interface JourneyOptions {
  scope: string;
  pagePath: (page: Page) => string | undefined;
  destination: (url: URL) => string | null;
  useNonce?: (path: string) => boolean;
  actionPath?: (element: Element) => string | null;
  onClick?: (click: JourneyClick, record: (name: string, fields: Fields) => void) => void;
  describe?: (element: Element, control: Control, target: ControlTarget) => Fields | null;
  exposures?: readonly {
    selector: string;
    attributes: readonly string[];
    describe: (element: Element, control: Fields) => ExposureEvent | null;
  }[];
}

export function createJourneyNavigation(options: JourneyOptions) {
  const nav = navigation(options.scope, options);
  const lifecycle = createPageLifecycle(nav);
  const history = createExposureHistory();
  let active: Visit | undefined;
  function source(visit: Visit): Source {
    const path = options.pagePath(visit.page);
    return {
      id: visit.page.page_view_id,
      page: { pageUrl: path ? location.origin + path : undefined },
      identity: visit.snapshot?.identity ?? {
        userId: visit.userId,
        deviceId: visit.deviceId ?? undefined,
      },
    };
  }
  return {
    history,
    arrive(next: Visit, reason: PageTransition) {
      Object.assign(history, createExposureHistory());
      active = next;
      return lifecycle.prepare(source(next), reason);
    },
    pageType: () => active?.page.page_type,
    context: lifecycle.context,
    click(
      event: MouseEvent,
      path: string,
      control: string,
      id: string,
      navigationId: string,
      newTab: boolean,
      anchor?: HTMLAnchorElement,
    ) {
      if (!active) return;
      nav.click(
        event,
        source(active),
        { target: location.origin + path, id, nav: navigationId, control, at: Date.now() },
        newTab,
        anchor,
      );
    },
    cancel: nav.cancel,
    navigating: nav.navigating,
    failure: nav.failure,
    hide: lifecycle.hide,
    clear() {
      active = undefined;
      Object.assign(history, createExposureHistory());
      lifecycle.clear();
    },
    stop() {
      active = undefined;
      Object.assign(history, createExposureHistory());
      lifecycle.stop();
    },
  };
}

const selector =
  'button,a[href],summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"],[role="switch"],[role="checkbox"],[role="radio"],input[type="submit"]';

function describe(
  el: Element,
  options: JourneyOptions,
  path: string | null = null,
  fragment = false,
  exposure = false,
) {
  const region =
    el.closest('header,nav,main,footer,aside,form,dialog,[role="dialog"]')?.tagName.toLowerCase() ??
    'body';
  const control = { ...controlDescription(el, exposure, { path, fragment }), region };
  const fields = options.describe?.(el, control, {
    path,
    fragment,
    position: control.position ?? 0,
  });
  return {
    ...control,
    ...fields,
    element_id: typeof fields?.element_id === 'string' ? fields.element_id : control.element_id,
  };
}

function observeControls(
  options: JourneyOptions,
  write: Write,
  history: ReturnType<typeof createExposureHistory>,
) {
  const rules = options.exposures;
  if (!rules?.length || typeof IntersectionObserver === 'undefined') return;
  try {
    return observeExposure({
      selector: rules.map((rule) => rule.selector).join(','),
      attributes: [
        ...new Set(rules.flatMap((rule) => rule.attributes)),
        'data-telemetry-expose',
        'data-telemetry-click',
      ],
      allowTall: true,
      history,
      describe(el) {
        const { path, fragment } = controlTarget(el, options);
        const control: Fields = describe(el, options, path, fragment, true);
        for (const rule of rules) {
          if (!el.matches(rule.selector)) continue;
          const result = rule.describe(el, control);
          if (!result) continue;
          const { name, anyHeight } = result;
          const regular = name === 'element_expose';
          const fields = regular ? control : result.fields;
          if (!fields) continue;
          return {
            key: JSON.stringify([name, fields]),
            oncePerPage: result.oncePerPage ?? !regular,
            anyHeight,
            emit(visible_ratio, duration_ms) {
              write(name, regular ? { ...fields, visible_ratio, duration_ms } : fields);
            },
          };
        }
      },
    });
  } catch {}
}

export function observeJourneyControls(
  nav: ReturnType<typeof createJourneyNavigation>,
  write: Write,
  options: JourneyOptions,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const listen = listener(signal);
  let scrollDepth: () => number;
  try {
    scrollDepth = gestures({
      nav,
      root: window,
      selector,
      signal,
      active: () => !signal.aborted,
      click(event, element) {
        const { anchor, link, path, fragment, newTab, destination, fields } = clickTarget(
          event,
          element,
          options,
        );
        const control = describe(element, options, path, fragment);
        const id = crypto.randomUUID();
        write('element_click', { ...control, ...fields }, id);
        if (destination)
          nav.click(
            event,
            destination,
            control.element_id,
            id,
            fields.navigation_id,
            newTab,
            anchor,
          );
        const pageType = nav.pageType();
        if (pageType)
          options.onClick?.({ element, event, link, pageType }, (name, properties) => {
            if (!signal.aborted) write(name, properties);
          });
      },
      failure: (item) => write('navigation_failed', item),
    });
    listen(window, 'pagehide', nav.hide);
    listen(document, 'submit', (event) => {
      const form = event.target;
      if (form instanceof HTMLFormElement && !form.closest(inactive))
        write('form_submit', { element_id: describe(form, options).element_id });
    });
    listen(document, 'change', (event) => {
      const el = event.target;
      if (
        el instanceof Element &&
        el.matches('select,input[type=checkbox],input[type=radio],input[type=range]') &&
        !el.closest(inactive)
      ) {
        const { tag, element_id } = describe(el, options);
        write('control_changed', { tag, element_id });
      }
    });
  } catch (error) {
    controller.abort();
    throw error;
  }
  function checkpoint() {
    const depth = scrollDepth();
    if (depth) write('scroll_depth', { depth });
  }
  const exposures = observeControls(options, write, nav.history);
  return {
    checkpoint,
    restartVisibility: () => exposures?.restart(),
    stop() {
      if (signal.aborted) return;
      controller.abort();
      exposures?.stop();
      checkpoint();
    },
  };
}
