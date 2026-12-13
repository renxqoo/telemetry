import type { Row } from './model';

type Scalar = string | number | boolean;
export interface FieldDraft {
  name: string;
  type: 'string' | 'number' | 'boolean';
  nullable: boolean;
  required?: boolean;
  values?: Scalar[];
  min?: number;
  max?: number;
}
export function eventDraft(project: Row, name = '') {
  const meta = project.event_metadata?.[name] ?? {};
  return {
    name,
    display_name: meta.display_name ?? name,
    owner: meta.owner ?? '',
    trigger: meta.trigger ?? '',
    version: meta.version ?? (name ? '' : 1),
    compatible_versions: meta.compatible_versions ?? [],
    state: meta.retired ? 'retired' : meta.deprecated ? 'deprecated' : 'active',
    fields: Object.entries(project.events[name] ?? {}).map(([key, rule]) => ({
      name: key,
      ...(rule as Omit<FieldDraft, 'name'>),
    })),
  };
}
function identifier(name: string, label: string) {
  if (!/^[a-z][a-z0-9_.-]{0,63}$/.test(name))
    throw new Error(
      label + '必须以小写字母开头，限 64 个字符，可用小写字母、数字、点、短横线和下划线',
    );
}
export function fieldsRecord(fields: FieldDraft[]) {
  const entries = new Map<string, Omit<FieldDraft, 'name'>>();
  for (const { name, ...rule } of fields) {
    identifier(name, '属性名称');
    if (entries.has(name)) throw new Error('属性名称重复 · ' + name);
    if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max)
      throw new Error(name + ' 的最小值不能大于最大值');
    if (
      rule.values?.some(
        (v) =>
          typeof v !== rule.type ||
          (typeof v === 'number' &&
            (!Number.isFinite(v) || v < (rule.min ?? -Infinity) || v > (rule.max ?? Infinity))),
      )
    )
      throw new Error('枚举类型或范围不正确 · ' + name);
    if (rule.values && new Set(rule.values).size !== rule.values.length)
      throw new Error('枚举值重复 · ' + name);
    entries.set(name, rule);
  }
  return Object.fromEntries(entries);
}
export function eventPatch(project: Row, draft: Row, current?: string, remove = false) {
  const events = { ...project.events },
    event_metadata = { ...project.event_metadata };
  const name: string = draft.name;
  if (remove) {
    delete events[name];
    delete event_metadata[name];
  } else {
    identifier(name, '事件标识');
    if (!current && Object.hasOwn(events, name)) throw new Error('事件标识已存在，请使用新的标识');
    if (current && name !== current) throw new Error('已有事件标识不可更改');
    if (!draft.display_name.trim()) throw new Error('请填写显示名称');
    const versions: number[] = draft.compatible_versions;
    if (
      versions.length > 32 ||
      versions.some((n) => !Number.isSafeInteger(n) || n < 1) ||
      new Set(versions).size !== versions.length
    )
      throw new Error('兼容版本须为不重复的正整数，最多 32 个');
    const fields = fieldsRecord(draft.fields);
    if (
      versions.length &&
      ((project.policy_mode !== 'standard' && !Object.hasOwn(fields, 'event_version')) ||
        (fields.event_version && fields.event_version.type !== 'number'))
    )
      throw new Error('兼容版本需要数字类型的 event_version 属性');
    events[name] = fields;
    const old = event_metadata[name] ?? {};
    event_metadata[name] = {
      display_name: draft.display_name.trim(),
      ...(draft.owner.trim() && { owner: draft.owner.trim() }),
      ...(draft.trigger.trim() && { trigger: draft.trigger.trim() }),
      ...(draft.version !== '' && { version: Number(draft.version) }),
      ...(versions.length && { compatible_versions: versions }),
      ...(draft.state === 'deprecated' || (draft.state === 'retired' && old.deprecated)
        ? { deprecated: true }
        : {}),
      ...(draft.state === 'retired' && { retired: true }),
    };
  }
  return { events, event_metadata };
}
export const stateLabels = { active: '正常', deprecated: '已弃用', retired: '已停用' };
export const types = { string: '文本', number: '数字', boolean: '布尔值' };
