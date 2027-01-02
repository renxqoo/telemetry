export { pageRules } from '../../protocol/src/page.js';
import { viewEvent, leaveEvent, pageRules } from '../../protocol/src/page.js';
import { utf8Bytes } from '../../protocol/src/bytes.js';
import type { PropertyValue } from '../../protocol/src/types.js';
import type * as Browser from './types.js';
import { propertyValues } from './property-values.js';
import { webVitalEvent } from '../../protocol/src/web-vitals.js';
export {
  reportEvidence,
  partitionTraffic,
  trafficMarkers,
  type TrafficType,
} from '../../protocol/src/traffic.js';
export { pageMeasurements } from '../../protocol/src/page-measurements.js';
export { campaignParameters } from './browser/attribution.js';

type Events = NonNullable<Browser.BrowserOptions['events']>;
export interface EventOptions<E extends Events = Events> {
  events: E;
  pageDimensions?: Browser.PropertyDefinitions;
  controlDimensions?: Browser.PropertyDefinitions;
}
const text = { type: 'string', maxBytes: 128 } as const;
export { text as controlText };
export function controlLabel(preferred: string, fallback: string) {
  return utf8Bytes(preferred) <= text.maxBytes ? preferred : fallback;
}
const count = { type: 'number', minimum: 0 } as const;
const trigger = { navigation_id: text, trigger_event_id: text };
const arrivalFields = {
  ...trigger,
  source_page_view_id: text,
  trigger_element_id: text,
  navigation_type: text,
  navigation_duration_ms: count,
};
const control = { element_id: text, element_name: text, tag: text, region: text, position: count };
const journeyEvents = {
  [webVitalEvent]: { metric: text, value: count, rating: text },
  page_segment: { source_page_view_id: text, segment_reason: text },
  page_checkpoint: { duration_ms: count },
  element_click: {
    ...control,
    navigation_id: text,
    navigation_target: text,
    href_host: text,
    href_path: { type: 'string', maxBytes: 256 },
  },
  element_expose: {
    ...control,
    duration_ms: count,
    visible_ratio: count,
  },
  navigation_failed: trigger,
  scroll_depth: { depth: count },
  form_submit: { element_id: text },
  control_changed: { element_id: text, tag: text },
} as const;

const pageFields = {
  locale: { type: 'string', maxBytes: 64 },
  page_type: { type: 'string', required: true },
  page_path: { type: 'string', required: true },
  channel: { type: 'string', required: true },
} as const;
const leaveFields = {
  duration_ms: { type: 'number', required: true, minimum: 1 },
  leave_reason: { type: 'string', maxBytes: 32 },
} as const;
export function pageEvents<const E extends Events>(options: EventOptions<E>) {
  const fields = { ...options.pageDimensions, ...pageFields };
  return {
    ...options.events,
    ...journeyEvents,
    element_click: { ...options.controlDimensions, ...journeyEvents.element_click },
    element_expose: { ...options.controlDimensions, ...journeyEvents.element_expose },
    [viewEvent]: { ...fields, ...arrivalFields },
    [leaveEvent]: { ...fields, ...leaveFields },
    account_login: {},
    account_logout: {},
  };
}

function attributes(rules: Browser.PropertyDefinitions) {
  return Object.fromEntries(
    Object.entries(rules).map(([field, rule]) => {
      const values: readonly PropertyValue[] | undefined = propertyValues(field, rule, 'event');
      if (values?.includes(null)) throw new Error('Use nullable for null values');
      return [
        field,
        {
          type: rule.type,
          required: rule.required ?? false,
          nullable: rule.nullable ?? false,
          ...(values && { values }),
          ...(rule.minimum !== undefined && { min: rule.minimum }),
          ...(rule.maximum !== undefined && { max: rule.maximum }),
        },
      ];
    }),
  );
}

export function eventCatalog(
  events: Events,
  descriptions: Record<string, readonly [string, string]>,
) {
  const entries = Object.entries(events);
  return {
    ...(events[viewEvent] && events[leaveEvent] ? { page_events: pageRules() } : {}),
    events: Object.fromEntries(entries.map(([name, rules]) => [name, attributes(rules)])),
    event_metadata: Object.fromEntries(
      entries.map(([name]) => {
        const [display_name, trigger] = descriptions[name]!;
        return [name, { display_name, trigger, version: 1 }];
      }),
    ),
  };
}
