import { LoaderCircle } from 'lucide-react';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from './components/ui/dialog';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { Button, Drawer, Failure, Raw, useApp } from './common';
import type { Row } from './model';
import { Fields, type Options } from './fields';
export { Fields };
export function JsonInput({
  value,
  set,
  onInvalid,
}: {
  value: unknown;
  set: (v: any) => void;
  onInvalid?: (v: boolean) => void;
}) {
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
          onInvalid?.(false);
          e.target.setCustomValidity('');
          set(next);
        } catch {
          onInvalid?.(true);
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
  after?: (result: any, data: Row) => void;
  secret?: boolean;
  closeOnSave?: boolean;
  result?: (response: Row, data: Row) => ReactNode;
  preview?: (data: Row) => ReactNode;
  confirm?: string;
  render?: (row: Row, set: (v: Row) => void) => ReactNode;
}
export function Editor({ edit, close }: { edit: Edit; close: () => void }) {
  const [discard, confirmDiscard] = useState(false);
  const [invalid, markInvalid] = useState(false);
  const { request, refresh, profile, notify, guard } = useApp();
  const [rev] = useState(edit.revision);
  const [data, set] = useState(edit.value ?? {}),
    [review, check] = useState<Row>(),
    [error, fail] = useState<unknown>(),
    [busy, wait] = useState(false),
    [done, finish] = useState(false),
    [response, result] = useState<Row>();
  const [json, mode] = useState(false);
  const [conflict, diff] = useState<Row>();
  function dismiss() {
    if (done && edit.result && edit.path.startsWith('admin/'))
      void profile().catch(() => notify('权限刷新失败，请重新加载页面'));
    close();
  }
  const dirty = !done && (invalid || JSON.stringify(data) !== JSON.stringify(edit.value ?? {}));
  useLayoutEffect(() => {
    if (!dirty && !busy) return;
    const position = history.state?.position ?? 0;
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    const stay = (event: PopStateEvent) => {
      const distance = position - (event.state?.position ?? 0);
      if (!distance) return;
      history.go(distance);
      if (!busy) confirmDiscard(true);
    };
    window.addEventListener('beforeunload', protect);
    guard.current = stay;
    return () => {
      window.removeEventListener('beforeunload', protect);
      guard.current = null;
    };
  }, [dirty, busy, guard]);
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
      if (edit.path.startsWith('admin/') && !edit.result) await profile();
      refresh();
      edit.after?.(value, data);
      if (edit.closeOnSave || (!edit.secret && !edit.after && value?.revision === undefined)) {
        notify(edit.name + ' · 已提交');
        close();
      }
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
        if (busy) return;
        if (dirty) confirmDiscard(true);
        else dismiss();
      }}
      desc={edit.note && typeof edit.note === 'string' ? edit.note : '请核对作用范围与变更内容'}
    >
      {discard && (
        <Dialog open onOpenChange={confirmDiscard}>
          <DialogContent showCloseButton={false} className="discard">
            <DialogTitle>放弃未保存的更改？</DialogTitle>
            <DialogDescription>关闭后将丢失本次修改。</DialogDescription>
            <div className="row">
              <Button variant="outline" onClick={() => confirmDiscard(false)}>
                继续编辑
              </Button>
              <Button variant="destructive" onClick={close}>
                放弃更改
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
      {done ? (
        <>
          <h3>{edit.result ? '凭证已创建' : '操作已提交'}</h3>
          {edit.secret && <p className="warn">一次性凭据仅在此显示，请立即安全保存。</p>}
          {response &&
            (edit.result ? (
              edit.result(response, data)
            ) : (
              <Raw
                value={response}
                label={edit.secret || response.dsn ? '接入信息' : '提交结果'}
                expanded={!!(edit.secret || response.dsn)}
              />
            ))}
          <Button onClick={dismiss}>关闭</Button>
        </>
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            e.currentTarget.closest('.drawer')?.scrollTo(0, 0);
            void submit();
          }}
        >
          <div className="steps">
            <span aria-current={!review ? 'step' : undefined}>
              1　{edit.result ? '配置接入' : edit.value ? '编辑内容' : '核对操作'}
            </span>
            <span aria-current={review ? 'step' : undefined}>2　确认提交</span>
            {edit.result && <span>3　安装与验证</span>}
          </div>
          <Failure error={error} />
          {rev !== undefined && <small>基于版本 {rev}</small>}
          {typeof edit.note !== 'string' && edit.note}
          {edit.before && <Raw value={edit.before} label="当前内容" expanded={!!review} />}
          {review ? (
            <>
              <p>{edit.confirm ?? '请确认以下操作，提交后会立即生效。'}</p>
              {edit.preview
                ? edit.preview(data)
                : edit.value && <Raw value={review} label="将提交" expanded />}
            </>
          ) : (
            edit.value && (
              <>
                {!edit.render && (
                  <div className="row">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={invalid}
                      onClick={() => mode(!json)}
                    >
                      {json ? '表单模式' : '高级模式'}
                    </Button>
                  </div>
                )}
                {json ? (
                  <JsonInput value={data} set={set} onInvalid={markInvalid} />
                ) : edit.render ? (
                  edit.render(data, set)
                ) : (
                  <Fields value={data} set={set} choices={edit.choices} locked={edit.locked} />
                )}
              </>
            )
          )}
          {conflict && <Raw expanded label="服务器当前版本" value={conflict} />}
          <div className="row editbar">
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
              {busy && <LoaderCircle className="animate-spin" />}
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
