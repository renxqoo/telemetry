import { useState, type ReactNode } from 'react';
import { Button, Drawer, Failure, Input, Raw, useApp } from './common';
import { title, type Row } from './model';

export type Options = Record<string, readonly string[]>;
export function Fields({
  value,
  set,
  choices = {},
  locked = [],
}: {
  value: Row;
  set: (v: Row) => void;
  choices?: Options;
  locked?: string[];
}) {
  return (
    <div className="fieldgrid">
      {Object.entries(value).map(([key, v]) => {
        const change = (next: unknown) => set({ ...value, [key]: next });
        const complex = v === null || typeof v === 'object';
        return (
          <label className={complex ? 'wide' : ''} key={key}>
            {title(key)}
            {locked.includes(key) ? (
              <b>{String(v)}</b>
            ) : choices[key] ? (
              <select value={v} onChange={(e) => change(e.target.value)}>
                {choices[key].map((a) => (
                  <option value={a} key={a}>
                    {a || '全部'}
                  </option>
                ))}
              </select>
            ) : complex ? (
              <JsonInput value={v} set={change} />
            ) : typeof v === 'boolean' ? (
              <input type="checkbox" checked={v} onChange={(e) => change(e.target.checked)} />
            ) : (
              <Input
                type={typeof v === 'number' ? 'number' : 'text'}
                step="any"
                value={v}
                onChange={(e) =>
                  change(typeof v === 'number' ? e.target.valueAsNumber : e.target.value)
                }
              />
            )}
          </label>
        );
      })}
    </div>
  );
}
export function JsonInput({ value, set }: { value: unknown; set: (v: any) => void }) {
  const [raw, write] = useState(JSON.stringify(value, null, 2));
  return (
    <textarea
      rows={Math.min(15, Math.max(3, raw.split('\n').length))}
      spellCheck={false}
      value={raw}
      onChange={(e) => {
        write(e.target.value);
        try {
          const next = JSON.parse(e.target.value);
          if (
            value !== null &&
            typeof value === 'object' &&
            (typeof next !== 'object' ||
              next === null ||
              Array.isArray(value) !== Array.isArray(next))
          )
            throw new Error('不匹配的数据结构');
          e.target.setCustomValidity('');
          set(next);
        } catch {
          e.target.setCustomValidity('JSON 格式无效');
        }
      }}
    />
  );
}
export function compact(input: Row) {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== '' && v !== undefined));
}
export interface Edit {
  name: string;
  path: string;
  method?: string;
  query?: Row;
  value?: Row;
  before?: Row;
  revision?: number;
  choices?: Options;
  locked?: string[];
  danger?: boolean;
  note?: ReactNode;
  transform?: (data: Row) => Row;
  after?: (result: any) => void;
  secret?: boolean;
  confirm?: string;
  render?: (row: Row, set: (v: Row) => void) => ReactNode;
}
export function Editor({ edit, close }: { edit: Edit; close: () => void }) {
  const { request, refresh, profile } = useApp();
  const [rev] = useState(edit.revision);
  const [data, set] = useState(edit.value ?? {}),
    [review, check] = useState<Row>(),
    [error, fail] = useState<unknown>(),
    [busy, wait] = useState(false),
    [done, finish] = useState(false),
    [response, result] = useState<Row>();
  const [json, mode] = useState(false);
  const [conflict, diff] = useState<Row>();
  async function submit() {
    if (busy || done) return;
    fail(undefined);
    if (!review) {
      try {
        check(edit.transform ? edit.transform(data) : compact(data));
      } catch (e) {
        fail(e);
      }
      return;
    }
    wait(true);
    try {
      const value = await request(
        edit.path,
        edit.query,
        edit.method ?? 'POST',
        edit.value ? review : undefined,
        rev,
      );
      finish(true);
      result(value);
      if (edit.path.startsWith('admin/')) await profile();
      refresh();
      edit.after?.(value);
      if (!edit.secret && !edit.after && value?.revision === undefined) close();
    } catch (e) {
      fail(e);
      if (
        e instanceof Error &&
        e.message.includes('409') &&
        edit.before &&
        edit.method === 'PATCH' &&
        /^(admin|boards)\//.test(edit.path)
      ) {
        try {
          diff(await request(edit.path));
        } catch {
          diff(undefined);
        }
      }
    } finally {
      wait(false);
    }
  }
  return (
    <Drawer
      name={edit.name}
      close={() => {
        if (!busy) close();
      }}
      desc={edit.note && typeof edit.note === 'string' ? edit.note : '请核对作用范围与变更内容'}
    >
      {done ? (
        <>
          <h3>操作已提交</h3>
          {edit.secret && <p className="warn">一次性凭据仅在此显示，请立即安全保存。</p>}
          {response && <Raw value={response} label="响应" expanded />}
          <Button onClick={close}>关闭</Button>
        </>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          {rev !== undefined && <small>基于版本 {rev}</small>}
          {typeof edit.note !== 'string' && edit.note}
          {edit.before && <Raw value={edit.before} label="当前内容" expanded={!!review} />}
          {review ? (
            <>
              <p>{edit.confirm ?? '请确认以下操作，提交后会立即生效。'}</p>
              {edit.value && <Raw value={review} label="将提交" expanded />}
            </>
          ) : (
            edit.value && (
              <>
                {!edit.render && (
                  <div className="row">
                    <Button type="button" variant="outline" size="sm" onClick={() => mode(!json)}>
                      {json ? '表单模式' : '编辑 JSON'}
                    </Button>
                  </div>
                )}
                {json ? (
                  <JsonInput value={data} set={set} />
                ) : edit.render ? (
                  edit.render(data, set)
                ) : (
                  <Fields value={data} set={set} choices={edit.choices} locked={edit.locked} />
                )}
              </>
            )
          )}
          <Failure error={error} />
          {conflict && <Raw expanded label="服务器当前版本" value={conflict} />}
          <div className="row">
            {review && (
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => check(undefined)}
              >
                返回修改
              </Button>
            )}
            <Button variant={edit.danger ? 'destructive' : 'default'} disabled={busy}>
              {busy ? '提交中' : review ? '确认提交' : '预览变更'}
            </Button>
          </div>
        </form>
      )}
      {done && <Failure error={error} />}
    </Drawer>
  );
}
export function useEditor() {
  const [edit, set] = useState<Edit>();
  const { pause } = useApp();
  return {
    edit: (action: Edit) => {
      pause();
      set(action);
    },
    editor: edit ? <Editor edit={edit} close={() => set(undefined)} /> : null,
  };
}
