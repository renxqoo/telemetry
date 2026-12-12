import { redactText } from '../../protocol/src/index.js';
import type { Properties, PropertyValue } from '../../protocol/src/types.js';
import type { Mapping, Calculations } from './event-catalog.js';

export function matches(properties: Properties, conditions: [string, PropertyValue][]) {
  return conditions.every(
    ([key, value]) => Object.hasOwn(properties, key) && properties[key] === value,
  );
}
function convert(
  value: PropertyValue,
  step: NonNullable<Mapping['transforms']>[number],
): PropertyValue | undefined {
  if (value === null) return null;
  if (typeof value === 'string' && (redactText(value).redacted || value.includes('[REDACTED')))
    return undefined;
  if (step.type === 'string') return String(value);
  if (step.type === 'boolean') {
    if (value === true || value === 'true' || value === 1) return true;
    if (value === false || value === 'false' || value === 0) return false;
    return undefined;
  }
  if (step.type === 'number' || step.scale !== undefined) {
    const n =
      step.type === 'number' &&
      typeof value === 'string' &&
      /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)
        ? Number(value)
        : value;
    if (
      typeof n !== 'number' ||
      !Number.isFinite(n) ||
      (Number.isInteger(n) && !Number.isSafeInteger(n))
    )
      return undefined;
    return n * (step.scale ?? 1);
  }
  return value;
}
export function calculate(properties: Properties, steps: Calculations) {
  const operand = (value: string | number) =>
    typeof value === 'number'
      ? value
      : Object.hasOwn(properties, value)
        ? properties[value]
        : undefined;
  for (const { to, op, left, right } of steps ?? []) {
    const a = operand(left),
      b = operand(right);
    if (typeof a !== 'number' || typeof b !== 'number' || Object.hasOwn(properties, to))
      return false;
    const result =
      op === 'add' ? a + b : op === 'subtract' ? a - b : op === 'multiply' ? a * b : a / b;
    if (!Number.isFinite(result) || (Number.isInteger(result) && !Number.isSafeInteger(result)))
      return false;
    properties[to] = result;
  }
  return true;
}
export function transform(input: Properties, rule: Mapping) {
  const output = { ...input };
  for (const step of rule.transforms ?? []) {
    if (!Object.hasOwn(output, step.from)) continue;
    if (step.from !== step.to && Object.hasOwn(output, step.to)) return undefined;
    const result = convert(output[step.from]!, step);
    if (result === undefined) return undefined;
    delete output[step.from];
    output[step.to] = result;
  }
  if (rule.target_version !== undefined) output.event_version = rule.target_version;
  return calculate(output, rule.compute) ? output : undefined;
}
