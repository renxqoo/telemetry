import { useState, useId, type ComponentProps } from 'react';
import { Activity, LogOut, Eye, EyeOff, LoaderCircle, UserRound, LockKeyhole } from 'lucide-react';
import { Button, Panel, Input, Failure, DataTable, requester, useApp } from './common';
import { display, type Session } from './model';
export function Logo() {
  return (
    <div className="brand">
      <div>
        <Activity size={22} strokeWidth={2.4} />
      </div>
      <div>
        Telemetry<small>监控管理台</small>
      </div>
    </div>
  );
}
type SignInProps = {
  session?: Session;
  accept: (value?: Session) => void;
};
export function LoginScreen({ ready, session, accept }: SignInProps & { ready: boolean }) {
  return (
    <main className="signin">
      <section className="signin-card" aria-busy={!ready} aria-labelledby="signin-title">
        <div className="signin-panel">
          <Logo />
          <h1 id="signin-title">{session ? '设置新密码' : '欢迎回来'}</h1>
          <p>{session ? '首次登录，请修改临时密码。' : '请使用管理员分配的账号登录'}</p>
          {ready ? (
            <SignIn session={session} accept={accept} />
          ) : (
            <div role="status" aria-label="正在加载">
              <LoaderCircle className="animate-spin" />
            </div>
          )}
        </div>
        <div className="signin-art" aria-hidden="true" />
      </section>
    </main>
  );
}
function Password({
  label,
  showIcon,
  ...props
}: ComponentProps<'input'> & { label: string; showIcon?: boolean }) {
  const [visible, toggle] = useState(false);
  const id = useId();
  return (
    <div className="password">
      <label htmlFor={id}>{label}</label>
      {showIcon && <LockKeyhole className="signin-icon" size={17} aria-hidden="true" />}
      <Input {...props} id={id} type={visible ? 'text' : 'password'} />
      <button
        type="button"
        aria-label={(visible ? '隐藏' : '显示') + label}
        aria-pressed={visible}
        onClick={() => toggle(!visible)}
      >
        {visible ? <EyeOff size={17} /> : <Eye size={17} />}
      </button>
    </div>
  );
}
export function SignIn({ session, accept }: SignInProps) {
  const [error, fail] = useState<unknown>(),
    [busy, wait] = useState(false);
  async function submit(form: HTMLFormElement) {
    const values = Object.fromEntries(new FormData(form));
    if (session && values.password !== values.repeat) {
      fail('新密码输入不一致');
      return;
    }
    wait(true);
    fail(undefined);
    try {
      const send = requester(session, undefined, () => accept());
      if (session) {
        await send('console/password', {}, 'POST', {
          current: values.current,
          password: values.password,
        });
        accept();
      } else accept(await send('console/session', {}, 'POST', values));
    } catch (e) {
      fail(
        !session && e instanceof Error && e.cause === 'unauthenticated'
          ? '登录失败，请检查登录信息。'
          : e,
      );
    } finally {
      wait(false);
    }
  }
  return (
    <form
      key={session ? 'change-password' : 'sign-in'}
      className="stack"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(e.currentTarget);
      }}
    >
      {session ? (
        <Password name="current" required label="当前密码" autoComplete="current-password" />
      ) : (
        <label className="signin-account">
          账号
          <UserRound className="signin-icon" size={18} aria-hidden="true" />
          <Input
            autoFocus
            name="login"
            required
            autoComplete="username"
            placeholder="请输入登录名"
          />
        </label>
      )}
      <Password
        label={session ? '新密码' : '密码'}
        showIcon={!session}
        name="password"
        required
        minLength={session ? 12 : 1}
        maxLength={256}
        autoComplete={session ? 'new-password' : 'current-password'}
        placeholder={session ? '至少 12 个字符' : '请输入密码'}
      />
      {session && (
        <Password name="repeat" label="确认新密码" required autoComplete="new-password" />
      )}
      <Failure error={error} />
      <Button type="submit" disabled={busy}>
        {busy ? '请稍候' : session ? '修改并重新登录' : '登录管理台'}
        {busy && <LoaderCircle className="animate-spin" />}
      </Button>
      {session?.must_change && (
        <Button
          type="button"
          variant="outline"
          onClick={() =>
            void requester(session)('console/session', {}, 'DELETE')
              .then(() => accept())
              .catch(fail)
          }
        >
          退出
        </Button>
      )}
    </form>
  );
}
export function Account({ accept }: { accept: () => void }) {
  const { session, logout } = useApp();
  return (
    <>
      <Panel
        name={session.display_name}
        note={'登录名 ' + session.login + ' · 到期 ' + display(session.expires_at)}
        tools={
          <Button variant="outline" onClick={() => void logout()}>
            <LogOut />
            退出登录
          </Button>
        }
      >
        <DataTable rows={session.projects} cols="name services environments permissions" />
      </Panel>
      <Panel name="修改密码">
        <SignIn session={session} accept={accept} />
      </Panel>
    </>
  );
}
