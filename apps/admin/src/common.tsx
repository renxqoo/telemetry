import { createContext, useContext, useState, type ReactNode } from 'react';
import { QueryClient, useQuery } from '@tanstack/react-query';
import { getCoreRowModel, useReactTable } from '@tanstack/react-table';
import {
  ChevronRight,
  ChevronLeft,
  LoaderCircle,
  Inbox,
  AlertCircle,
  Copy,
  Check,
} from 'lucide-react';
import { Card } from './components/ui/card';
import { Button } from './components/ui/button';
import { Input } from './components/ui/input';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from './components/ui/sheet';
import { params, display, title, type Row, type Session, type Range, type Project } from './model';
export { Button, Input };
export const client = new QueryClient({
  defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0, staleTime: 10000 },
  },
});
export type Requester = (
  path: string,
  query?: Row,
  method?: string,
  body?: unknown,
  revision?: number,
  signal?: AbortSignal,
) => Promise<any>;
const errors: Record<string, string> = {
  unauthenticated: '登录信息无效或会话已过期',
  forbidden: '当前身份没有该范围的访问权限',
  invalid_request: '请求参数有误，请检查条件与格式',
  config_conflict: '版本冲突或变更不允许，请刷新核对后重试',
  not_found: '未找到匹配的记录',
  invalid_cursor: '分页已过期，请返回第一页',
  overloaded: '请求繁忙，请稍后重试',
  storage_unavailable: '存储暂不可用，请核实操作结果',
};
export function requester(session?: Session, project?: string, expired?: () => void): Requester {
  return async (path, query, method = 'GET', body, revision, signal) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (session) headers['x-csrf-token'] = session.csrf;
    if (project) headers['x-project-id'] = project;
    if (revision !== undefined) headers['if-match'] = '"' + revision + '"';
    const res = await fetch('/v1/' + path + params(query), {
      method,
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal,
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
    });
    const text = await res.text();
    let result;
    if (text && res.headers.get('content-type')?.includes('json')) result = JSON.parse(text);
    else if (text) result = text;
    if (!res.ok) {
      if (res.status === 401) expired?.();
      const code = result?.error?.code;
      throw new Error(
        (errors[code] ?? code ?? '请求失败') +
          ' · ' +
          res.status +
          (result?.request_id ? ' · ' + result.request_id : ''),
      );
    }
    if (method === 'GET' && path.startsWith('admin/')) {
      const tag = res.headers.get('etag');
      if (!tag || !/^"[1-9][0-9]*"$/.test(tag)) throw new Error('未获得配置版本，请刷新后重试');
      result.revision = Number(tag.slice(1, -1));
    }
    return result;
  };
}
export interface Workspace {
  session: Session;
  project: Project;
  scope: Row;
  range: Range;
  service: string;
  environment: string;
  page: string;
  filters: Row;
  request: Requester;
  can: (...keys: string[]) => boolean;
  go: (page: string, filters?: Row) => void;
  focus: (range: Range) => void;
  select: (service: string) => void;
  refresh: () => void;
  profile: () => Promise<void>;
  logout: () => Promise<void>;
  pause: () => void;
}
export const Context = createContext<Workspace | null>(null);
export const useApp = () => useContext(Context)!;
export function useData(path: string, query?: Row, enabled = true) {
  const { request, session, project } = useApp();
  return useQuery<Row>({
    queryKey: [session.id, project.id, path, query],
    queryFn: ({ signal }) => request(path, query, 'GET', undefined, undefined, signal),
    enabled: enabled && !!path,
  });
}
export function usePage(path: string, query: Row, enabled = true) {
  const { pause } = useApp();
  const [cursor, set] = useState<{ id: string; chain: string[] }>({ id: '', chain: [] });
  const id = path + params(query);
  const chain = cursor.id === id ? cursor.chain : [];
  const result = useData(path, { ...query, cursor: chain.at(-1) }, enabled);
  const next = result.data?.next_cursor;
  const pager =
    chain.length || next ? (
      <div className="pager">
        <Button
          variant="outline"
          size="sm"
          disabled={!chain.length}
          onClick={() => set({ id, chain: chain.slice(0, -1) })}
        >
          <ChevronLeft />
          上页
        </Button>{' '}
        第 {chain.length + 1} 页{' '}
        <Button
          variant="outline"
          size="sm"
          disabled={!next}
          onClick={() => {
            pause();
            set({ id, chain: [...chain, next] });
          }}
        >
          下页
          <ChevronRight />
        </Button>
      </div>
    ) : null;
  return { ...result, pager };
}
export function Panel({
  name,
  tools,
  children,
  className = '',
  note,
}: {
  name: ReactNode;
  tools?: ReactNode;
  children: ReactNode;
  className?: string;
  note?: ReactNode;
}) {
  return (
    <Card className={'panel ' + className}>
      <div className="panelhead">
        <div>
          <h2>{name}</h2>
          {note && <small>{note}</small>}
        </div>
        {tools}
      </div>
      {children}
    </Card>
  );
}
export function Empty({ text = '当前范围暂无数据' }: { text?: string }) {
  return (
    <div className="empty">
      <Inbox size={21} />
      {text}
    </div>
  );
}
export function Failure({ error }: { error: unknown }) {
  return error ? (
    <div role="alert" className="failure">
      <AlertCircle size={16} />
      {error instanceof Error ? error.message : typeof error === 'string' ? error : '操作失败'}
    </div>
  ) : null;
}
export function Result({
  value,
  children,
}: {
  value: { isLoading: boolean; error: unknown; data?: Row };
  children: (v: Row) => ReactNode;
}) {
  if (value.error) return <Failure error={value.error} />;
  if (value.isLoading)
    return (
      <div className="empty">
        <LoaderCircle className="animate-spin" />
        读取中
      </div>
    );
  if (!value.data) return <Empty />;
  return (
    <>
      {value.data.partial && <p className="warn">范围超出保留期，统计可能不完整</p>}
      {children(value.data)}
    </>
  );
}
export function DataTable({
  rows = [],
  cols,
  open,
  actions,
  format,
}: {
  rows?: Row[];
  cols?: string;
  open?: (r: Row) => void;
  actions?: (r: Row) => ReactNode;
  format?: (key: string, row: Row) => ReactNode;
}) {
  const keys = cols
    ? cols.split(' ')
    : Array.from(new Set(rows.slice(0, 30).flatMap((r) => Object.keys(r))));
  const table = useReactTable<Row>({
    columns: keys.map((k) => ({ id: k, accessorFn: (r) => r[k] })),
    data: rows,
    getCoreRowModel: getCoreRowModel(),
  });
  if (!rows.length) return <Empty />;
  return (
    <div className="gridscroll">
      <table>
        <thead>
          <tr>
            {keys.map((k) => (
              <th key={k}>{title(k)}</th>
            ))}
            {actions && <th>操作</th>}
          </tr>
        </thead>
        <tbody>
          {table.getRowModel().rows.map(({ id, original: r }) => (
            <tr key={id} className={open ? 'clickable' : ''} onClick={() => open?.(r)}>
              {keys.map((k, i) => {
                const cell = r[k];
                const v =
                  cell && typeof cell === 'object'
                    ? Array.isArray(cell) && cell.every((x) => typeof x !== 'object')
                      ? cell.join('、') || '—'
                      : Object.keys(cell).length + ' 项'
                    : display(cell, k);
                const item =
                  format?.(k, r) ??
                  (['status', 'state', 'level', 'ready', 'enabled'].includes(k) ? (
                    <span className="badge" data-value={v}>
                      {v}
                    </span>
                  ) : (
                    v
                  ));
                return (
                  <td key={k} title={v}>
                    {open && !i ? <button className="link">{item}</button> : item}
                  </td>
                );
              })}
              {actions && (
                <td onClick={(e) => e.stopPropagation()}>
                  <div className="row">{actions(r)}</div>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
function RecordValue({ value, field }: { value: unknown; field?: string }) {
  const [limit, more] = useState(32);
  if (value === null || typeof value !== 'object') return <>{display(value, field)}</>;
  const items = Object.entries(value);
  if (!items.length) return <small>未设置</small>;
  const list = Array.isArray(value);
  return (
    <>
      <dl className="record">
        {items.slice(0, limit).map(([k, v], i) => (
          <div key={k} style={{ display: 'contents' }}>
            <dt>{list ? '第 ' + (i + 1) + ' 项' : title(k)}</dt>
            <dd>
              {v && typeof v === 'object' ? (
                Object.keys(v).length === 0 ? (
                  <small>未设置</small>
                ) : Array.isArray(v) && v.length <= 12 && v.every((x) => typeof x !== 'object') ? (
                  v.map((x, j) => (
                    <span key={j} className="chip" title={String(x)}>
                      {display(x)}
                    </span>
                  ))
                ) : (
                  <details>
                    <summary>{Object.keys(v).length} 项 · 展开查看</summary>
                    <RecordValue value={v} />
                  </details>
                )
              ) : (
                <>
                  {display(v, k)}
                  {['token', 'dsn', 'temporary_password', 'key'].includes(k) &&
                    typeof v === 'string' && <CopyValue text={v} label={'复制' + title(k)} />}
                </>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {items.length > limit && (
        <Button variant="outline" type="button" size="sm" onClick={() => more(limit + 32)}>
          显示更多
        </Button>
      )}
    </>
  );
}
function CopyValue({ text, label }: { text: string; label: string }) {
  const [copied, set] = useState<boolean>();
  return (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={() =>
        void navigator.clipboard
          .writeText(text)
          .then(() => set(true))
          .catch(() => set(false))
      }
    >
      {copied ? <Check /> : <Copy />}
      {copied ? '已复制' : copied === false ? '复制失败' : label}
    </Button>
  );
}
export function Raw({
  value,
  label = '查看数据',
  expanded = false,
}: {
  value: unknown;
  label?: string;
  expanded?: boolean;
}) {
  const [show, set] = useState(false);
  const [mounted, open] = useState(expanded);
  return (
    <details open={expanded} className="objectview" onToggle={(e) => open(e.currentTarget.open)}>
      <summary>{label}</summary>
      {mounted && (
        <>
          <div className="row">
            <Button type="button" size="sm" variant="ghost" onClick={() => set(!show)}>
              {show ? '字段视图' : '查看原文'}
            </Button>
            <CopyValue text={JSON.stringify(value, null, 2) ?? ''} label="复制" />
          </div>
          {show ? <pre>{JSON.stringify(value, null, 2)}</pre> : <RecordValue value={value} />}
        </>
      )}
    </details>
  );
}
export function Drawer({
  name,
  close,
  children,
  desc = '当前项目与权限范围内的记录',
}: {
  name: string;
  close: () => void;
  children: ReactNode;
  desc?: string;
}) {
  return (
    <Sheet
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
    >
      <SheetContent className="drawer">
        <SheetHeader>
          <SheetTitle>{name}</SheetTitle>
          <SheetDescription>{desc}</SheetDescription>
        </SheetHeader>
        <div className="stack">{children}</div>
      </SheetContent>
    </Sheet>
  );
}
export function Choice({
  value,
  options,
  onChange,
  label,
  empty,
}: {
  value: string;
  options: readonly string[];
  onChange: (v: string) => void;
  label: string;
  empty?: string;
}) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      {empty && <option value="">{empty}</option>}
      {options.map((v) => (
        <option key={v} value={v}>
          {title(v)}
        </option>
      ))}
    </select>
  );
}
export function Filters({
  fields,
  value,
  apply,
  choices = {},
}: {
  fields: string;
  value: Row;
  apply: (v: Row) => void;
  choices?: Record<string, string[]>;
}) {
  return (
    <form
      key={JSON.stringify(value)}
      className="filters"
      onSubmit={(e) => {
        e.preventDefault();
        apply(Object.fromEntries([...new FormData(e.currentTarget)].filter(([, v]) => v !== '')));
      }}
    >
      {fields.split(' ').map((key) =>
        choices[key] ? (
          <select key={key} name={key} defaultValue={value[key]} aria-label={title(key)}>
            <option value="">全部{title(key)}</option>
            {choices[key].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        ) : (
          <Input
            key={key}
            name={key}
            placeholder={title(key)}
            aria-label={title(key)}
            defaultValue={value[key]}
          />
        ),
      )}
      <Button>查询</Button>
      <Button type="button" variant="ghost" onClick={() => apply({})}>
        重置
      </Button>
    </form>
  );
}
export function Tabs({
  values,
  current,
  change,
}: {
  values: string[];
  current: string;
  change: (tab: string) => void;
}) {
  return (
    <div className="tabs">
      {values.map((label) => (
        <button key={label} aria-pressed={current === label} onClick={() => change(label)}>
          {label}
        </button>
      ))}
    </div>
  );
}
