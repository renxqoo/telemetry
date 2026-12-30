import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { Button, Drawer, Empty, Input, useApp, useData } from './common';
import { display, interval, maxWindowDays, period, type Row } from './model';
import { eventLabel } from './bi-data';

export function useObservedEvents(service?: string, enabled = true, prefix?: string) {
  const { scope, range, can } = useApp();
  const recent = period(maxWindowDays('events') * 1440, Date.parse(range.to));
  const shortened = Date.parse(range.from) < Date.parse(recent.from);
  const window = shortened ? recent : range;
  const observed = useData(
    'monitoring/facets',
    {
      ...scope,
      service: service || scope.service,
      ...window,
      step: interval(window),
      field: 'event_name',
      ...(prefix && { prefix }),
      limit: 100,
    },
    enabled && can('read:events'),
  );
  return { shortened, observed };
}
export function EventPicker({
  name,
  value,
  catalog,
  change,
  empty = '请选择事件',
  service,
  exclude = [],
  error = false,
}: {
  name: string;
  value: string;
  catalog: Row;
  change: (v: string) => void;
  empty?: string;
  service?: string;
  exclude?: string[];
  error?: boolean;
}) {
  const { scope, drafts, project } = useApp();
  const recentKey = JSON.stringify([
    'recent',
    project.id,
    scope.environment,
    service || scope.service,
  ]);
  const used: string[] = drafts?.get(recentKey)?.events ?? [];
  const [open, show] = useState(false);
  const [text, search] = useState('');
  const { shortened, observed } = useObservedEvents(service, !error);
  const query = text.trim();
  const more = !error && (observed.data?.truncated || observed.data?.next_cursor);
  const lookup = open && more && query.length <= 64 ? query : '';
  const [prefix, setPrefix] = useState('');
  useEffect(() => {
    if (!lookup) return;
    const timer = setTimeout(() => setPrefix(lookup), 250);
    return () => clearTimeout(timer);
  }, [lookup]);
  const active = !!lookup && lookup === prefix;
  const { observed: matches } = useObservedEvents(service, active, active ? prefix : undefined);
  const searching = lookup && (!active || matches.isFetching);
  const labels = catalog.event_labels ?? {};
  const allowed = (n: string) => !exclude.includes(n) || n === value;
  const registered = error ? [] : Object.keys(catalog.events ?? {}).filter(allowed);
  const counts = new Map<string, number>(
    (error ? [] : (observed.data?.items ?? [])).map((r: Row) => [r.value, r.count]),
  );
  if (active) for (const item of matches.data?.items ?? []) counts.set(item.value, item.count);
  const other = [...counts.keys()].filter(
    (n) => allowed(n) && !Object.hasOwn(catalog.events ?? {}, n),
  );
  const names = [...registered, ...other];
  const found = names.filter((n) =>
    (n + ' ' + eventLabel(n, labels)).toLowerCase().includes(query.toLowerCase()),
  );
  const title = name === '事件名' ? '查找事件' : '查找' + name;
  function close() {
    show(false);
    search('');
    setPrefix('');
  }
  function select(n: string) {
    if (n && !error && drafts) {
      drafts.delete(recentKey);
      drafts.set(recentKey, { events: [n, ...used.filter((k) => k !== n)].slice(0, 6) });
      if (drafts.size > 32) drafts.delete(drafts.keys().next().value!);
    }
    close();
    change(n);
  }
  return (
    <div className="bi-picker">
      <select aria-label={name} value={value ?? ''} onChange={(e) => select(e.target.value)}>
        <option value="">{empty}</option>
        {value && !names.includes(value) && <option value={value}>{value}</option>}
        {!!registered.length && (
          <optgroup label="已登记">
            {registered.map((n) => (
              <option value={n} key={n}>
                {Object.hasOwn(labels, n) ? labels[n] + ' · ' + n : n}
              </option>
            ))}
          </optgroup>
        )}
        {!!other.length && (
          <optgroup label={shortened ? '最近 7 天收到 · 未登记' : '当前时段收到 · 未登记'}>
            {other.map((n) => (
              <option value={n} key={n}>
                {n} · {display(counts.get(n))} 次
              </option>
            ))}
          </optgroup>
        )}
      </select>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={title}
        title={title}
        onClick={() => show(true)}
      >
        <Search />
      </Button>
      {open && (
        <Drawer
          name={title}
          desc={error ? '输入异常名称。' : '可搜索业务名称、事件标识，或直接输入未登记的标识。'}
          close={close}
        >
          <Input
            autoFocus
            type="search"
            value={text}
            placeholder="输入名称或标识"
            onChange={(e) => search(e.target.value)}
          />
          {!error && (
            <small>
              {observed.isError
                ? '最近事件读取失败，仍可按标识选择。'
                : observed.isLoading
                  ? '正在读取近期事件…'
                  : (shortened ? '所选区间最后 7 天' : '当前时段') +
                    ' · ' +
                    (service || scope.service || '全部服务') +
                    ' · 最多展示触发次数前 100 的实收事件'}
            </small>
          )}
          {more && (
            <small role="status">
              {searching
                ? '正在查找同前缀的实收事件…'
                : active && matches.isError
                  ? '前缀查询失败，仍可按完整标识选择。'
                  : '输入标识前缀可查找更多实收事件，前缀区分大小写。'}
            </small>
          )}
          {!query && !error && used.some((n) => allowed(n)) && (
            <div className="row">
              <small>最近使用</small>
              {used.filter(allowed).map((n) => (
                <Button key={n} size="sm" variant="outline" onClick={() => select(n)}>
                  {eventLabel(n, labels)}
                </Button>
              ))}
            </div>
          )}
          {query && !searching && allowed(query) && !names.includes(query) && (
            <Button type="button" disabled={query.length > 64} onClick={() => select(query)}>
              使用标识「{query}」
            </Button>
          )}
          <div className="bi-events">
            {found.map((n) => (
              <button type="button" key={n} onClick={() => select(n)}>
                <span>
                  {eventLabel(n, labels)}
                  {Object.hasOwn(labels, n) && <small> · {n}</small>}
                </span>
                <small>
                  {Object.hasOwn(catalog.events ?? {}, n) ? '已登记' : '未登记'}
                  {counts.has(n) ? ' · ' + display(counts.get(n)) + ' 次' : ''}
                </small>
              </button>
            ))}
          </div>
          {!error && !found.length && !searching && !observed.isLoading && (
            <Empty text="没有匹配的候选事件" />
          )}
        </Drawer>
      )}
    </div>
  );
}
