import { useEffect, useRef, useState, type SubmitEvent } from 'react';
import { Search } from 'lucide-react';
import { Button, Failure, Input, Panel, useApp } from './common';
import { title, type Row } from './model';

const queries = {
  resolve: { label: '按别名查账号', fields: ['namespace', 'external_id'] },
  history: { label: '账号变更历史', fields: ['account_id'] },
  profile: { label: '用户画像历史', fields: ['user_id'] },
  behavior: { label: '账号行为', fields: ['account_id', 'from', 'to'] },
  organization: { label: '组织成员与属性', fields: ['organization_id'] },
  erasure: { label: '遗忘进度', fields: ['job_id'] },
};

type Action = keyof typeof queries;
type Values = Record<string, string>;

function localTime(iso: string) {
  const date = new Date(iso);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
}

function problem(key: string, values: Values) {
  const value = values[key];
  if (!value?.trim()) return '请填写' + title(key);
  if (key === 'namespace') {
    if (!/^[a-z][a-z0-9_.-]{0,31}$/.test(value))
      return '以小写字母开头，限 32 位小写字母、数字、点、下划线或短横线';
  } else if (key === 'job_id') {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) &&
      value !== '00000000-0000-0000-0000-000000000000' &&
      value !== 'ffffffff-ffff-ffff-ffff-ffffffffffff'
    )
      return '请输入有效的任务 UUID';
  } else if (key === 'from' || key === 'to') {
    if (!Number.isFinite(Date.parse(value)) || !/^\d{4}-/.test(value)) return '请选择有效时间';
    if (key === 'to') {
      const span = Date.parse(value) - Date.parse(values.from);
      if (span <= 0) return '结束时间须晚于开始时间';
      if (span > 90 * 86400000) return '查询范围不能超过 90 天';
    }
  } else if (value.includes('\0') || new TextEncoder().encode(value).length > 128) {
    return title(key) + '不能包含空字符，长度不能超过 128 字节';
  }
}

export function AccountQuery({ show }: { show: (result: Row) => void }) {
  const { request, environment, range, filters } = useApp();
  const [action, select] = useState<Action>('resolve');
  const [values, set] = useState<Values>({});
  const [submitted, validate] = useState(false);
  const [error, fail] = useState<unknown>();
  const [busy, wait] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const fields = queries[action].fields;
  const errors = Object.fromEntries(fields.map((key) => [key, problem(key, values)]));

  function change(next: Action) {
    select(next);
    set(
      next === 'behavior'
        ? { from: localTime(range.from), to: localTime(range.to) }
        : next === 'profile'
          ? { user_id: filters.user_id ?? '' }
          : {},
    );
    fail(undefined);
    validate(false);
  }

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
    validate(true);
    const invalid = fields.find((key) => errors[key]);
    if (invalid) {
      event.currentTarget.querySelector<HTMLInputElement>('[name="' + invalid + '"]')?.focus();
      return;
    }
    const query =
      action === 'behavior'
        ? {
            action,
            ...values,
            from: new Date(values.from).toISOString(),
            to: new Date(values.to).toISOString(),
          }
        : { action, ...values };
    const controller = new AbortController();
    active.current = controller;
    fail(undefined);
    wait(true);
    try {
      const result = await request(
        'accounts/query',
        {},
        'POST',
        { environment, query },
        undefined,
        controller.signal,
      );
      if (!controller.signal.aborted) show(result);
    } catch (reason) {
      if (!controller.signal.aborted) fail(reason);
    } finally {
      active.current = null;
      wait(false);
    }
  }

  return (
    <Panel
      name="账号、别名与组织"
      className="account-panel"
      note={
        action === 'behavior'
          ? '使用本地时间，最多查询 90 天的账号行为。'
          : '查询账号关系需要当前项目全部服务的权限。'
      }
    >
      <form className="account-query" noValidate onSubmit={submit}>
        <label>
          查询类型
          <select
            aria-label="查询类型"
            value={action}
            disabled={busy}
            onChange={(e) => change(e.target.value as Action)}
          >
            {Object.entries(queries).map(([value, item]) => (
              <option key={value} value={value}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
        {fields.map((key) => {
          const message = submitted && errors[key];
          const time = key === 'from' || key === 'to';
          const label = title(key);
          return (
            <label key={key}>
              {label}
              <Input
                name={key}
                aria-label={label}
                required
                disabled={busy}
                type={time ? 'datetime-local' : 'text'}
                step={time ? 'any' : undefined}
                aria-invalid={!!message}
                aria-describedby={message ? 'account-error-' + key : undefined}
                placeholder={
                  key === 'namespace'
                    ? '输入绑定时的命名空间'
                    : key === 'job_id'
                      ? '请输入任务 UUID'
                      : '请输入' + label
                }
                value={values[key] ?? ''}
                onChange={(e) => {
                  fail(undefined);
                  set({ ...values, [key]: e.target.value });
                }}
              />
              {message && (
                <small role="alert" id={'account-error-' + key}>
                  {message}
                </small>
              )}
            </label>
          );
        })}
        <Button type="submit" disabled={busy}>
          <Search />
          {busy ? '查询中…' : '查询关系'}
        </Button>
      </form>
      <Failure error={error} />
    </Panel>
  );
}
