import { CollectionAlert } from './collection-quality';
import { createRoot } from 'react-dom/client';
import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useEffect,
  useState,
  useRef,
  type ComponentType,
} from 'react';
import { QueryClientProvider, useIsFetching } from '@tanstack/react-query';
import {
  Activity,
  Funnel,
  CalendarDays,
  Route,
  ChartColumn,
  ChartScatter,
  Calculator,
  Table2,
  UsersRound,
  Contact,
  FileChartColumn,
  Sheet,
  Link2,
  Layers,
  Radio,
  ArrowRightLeft,
  Bell,
  Boxes,
  Bug,
  ChartNoAxesCombined,
  ChartPie,
  ChevronDown,
  ClipboardList,
  Clock,
  Database,
  FileText,
  FolderKanban,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  ListChecks,
  LogOut,
  Menu,
  Moon,
  Network,
  PanelLeft,
  PlayCircle,
  RadioTower,
  RefreshCw,
  RotateCcw,
  Check,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Sun,
  Users,
  UserRound,
  Workflow,
  type LucideIcon,
} from 'lucide-react';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from './components/ui/command';
import { Button, Choice, Context, client, requester, Failure, Input, Drawer } from './common';
import {
  sharedView,
  maxWindowDays,
  params,
  period,
  type Range,
  type Row,
  type Session,
} from './model';
import { t, toggleLocale, useLocale } from './i18n';
import { LoginScreen, Logo, Account } from './auth';
import { Overview, Dependencies } from './dashboard';
import { Explore, Issues, Traces } from './explore';
import { Members, ProjectAdmin, Diagnostics, Health } from './governance';
import { Inbox } from './report-inbox';
const Boards = lazy(() => import('./boards').then((m) => ({ default: m.Boards })));
import { Alerts, Deliveries, Jobs, People } from './operations';
import './styles/index.css';
import './styles/app.css';
import './styles/experience.css';
import './styles/signin.css';
import './styles/bi.css';
import './styles/reports.css';
import './styles/review.css';
import './styles/connections.css';
import './styles/studio.css';
import './styles/monitoring.css';
const Connections = lazy(() => import('./connections').then((m) => ({ default: m.Connections })));
const LiveDebug = lazy(() => import('./live-debug').then((m) => ({ default: m.LiveDebug })));
const BusinessOverview = lazy(() =>
  import('./bi-workbench').then((m) => ({ default: m.BusinessOverview })),
);
const Analytics = lazy(() => import('./analytics').then((m) => ({ default: m.Analytics })));
const Replays = lazy(() => import('./replay').then((m) => ({ default: m.Replays })));
type Page = [string, string, LucideIcon, ComponentType<{ accept: () => void }>, string];
const monitored = 'read:events read:errors read:traces';
const rules = 'read:errors manage:alerts admin:control';
const admin = 'admin:control platform';
const ProjectReport = lazy(() => import('./project-report'));
const Operating = lazy(() => import('./operating'));
const Segments = lazy(() => import('./segments').then((m) => ({ default: m.Segments })));
const Pivot = lazy(() => import('./pivot').then((m) => ({ default: m.Pivot })));
const Library = lazy(() => import('./library').then((m) => ({ default: m.Library })));
const LlmObservability = lazy(() => import('./llm').then((m) => ({ default: m.LlmObservability })));
const bi = '数据分析',
  monitor = '应用监控',
  dataSpace = '数据管理',
  system = '系统管理';
const spaceIcons: Record<string, LucideIcon> = {
  [bi]: ChartNoAxesCombined,
  [monitor]: Activity,
  [dataSpace]: Database,
  [system]: Settings,
};
const read = 'read:events';
const groups: [string, string, Page[]][] = [
  [
    bi,
    '工作台',
    [
      ['insights', '数据概览', ChartPie, BusinessOverview, read],
      ['indicators', '经营目标', ChartColumn, Operating, read],
      ['project-report', '项目报表', FileChartColumn, ProjectReport, read],
      ['boards', '自定义看板', LayoutGrid, Boards, monitored],
      ['jobs', '报告中心', FileChartColumn, Jobs, read],
    ],
  ],
  [
    bi,
    '行为分析',
    [
      ['pages', '页面分析', LayoutGrid, Operating, read],
      ['analytics', '事件分析', ChartNoAxesCombined, Analytics, 'read:events read:errors'],
      ['funnel', '漏斗分析', Funnel, Analytics, read],
      ['retention', '留存分析', CalendarDays, Analytics, read],
      ['path', '路径分析', Route, Analytics, read],
      ['models', '更多分析', ChartScatter, Analytics, 'read:events read:errors'],
    ],
  ],
  [
    bi,
    '用户分析',
    [
      ['visitors', '用户旅程', Route, Operating, 'read:journeys'],
      ['people', '用户画像', UserRound, People, 'read:events read:errors'],
      ['segments', '用户分群', UsersRound, Segments, read],
    ],
  ],
  [
    bi,
    '数据探索',
    [
      ['pivot', '多维分析', Table2, Pivot, read],
      ['metric', '组合指标', Calculator, Analytics, read],
      ['library', '指标中心', ChartColumn, Library, read],
      ['events', '事件明细', Activity, Explore, read],
      ['sql', 'SQL 查询', Sheet, Analytics, 'run:sql'],
    ],
  ],
  [
    monitor,
    '监控',
    [
      ['overview', '监控总览', LayoutDashboard, Overview, monitored],
      ['services', '服务监控', Boxes, Traces, monitored],
      ['issues', '错误中心', Bug, Issues, 'read:errors manage:issues'],
      ['traces', '链路性能', Workflow, Traces, 'read:traces'],
      ['llm', 'AI 观测', Sparkles, LlmObservability, 'read:traces'],
      ['dependencies', '服务依赖', Network, Dependencies, 'read:traces'],
      ['logs', '日志检索', FileText, Explore, 'read:logs'],

      ['errors', '异常样本', ClipboardList, Explore, 'read:errors'],
    ],
  ],
  [
    monitor,
    '告警与发布',
    [
      ['alerts', '告警规则', Bell, Alerts, rules],
      ['deliveries', '投递分析', ArrowRightLeft, Deliveries, rules],

      ['replays', '会话回放', PlayCircle, Replays, 'read:replays'],

      [
        'releases',
        '版本与 SourceMap',
        FolderKanban,
        ProjectAdmin,
        'read:errors manage:sourcemaps admin:control',
      ],
    ],
  ],
  [
    dataSpace,
    '数据接入',
    [
      ['connect', '接入中心', Link2, Connections, admin],
      ['applications', '应用与服务', Boxes, Connections, admin],
      ['environments', '环境管理', Layers, Connections, admin],
      ['credentials', '接入凭证', KeyRound, Connections, admin],
      ['debug', '实时调试', Radio, LiveDebug, 'read:events'],
      ['diagnostics', '接入诊断', RadioTower, Diagnostics, 'read:events read:errors admin:control'],
    ],
  ],
  [
    dataSpace,
    '数据治理',
    [
      ['inventory', '数据盘点', ListChecks, Operating, read],
      ['governance', '事件治理', Database, ProjectAdmin, admin],
      ['inspection', '质量巡检', ListChecks, Analytics, read],
      ['accounts', '账号与组织', Contact, People, read],
      ['policies', '项目策略', ShieldCheck, ProjectAdmin, admin],
    ],
  ],
  [
    system,
    '项目与管理',
    [
      ['projects', '项目管理', FolderKanban, ProjectAdmin, admin],

      ['members', '成员授权', Users, Members, 'platform'],
      ['audit', '操作审计', ClipboardList, Members, 'audit'],
      ['health', '平台状态', RadioTower, Health, 'platform'],
      ['settings', '平台设置', Settings, ProjectAdmin, 'platform'],
    ],
  ],
];
const completeWeek = '最近 7 个完整日';
function lastWeek() {
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - 7);
  return { from: start.toISOString(), to: end.toISOString() };
}
const presets: Record<string, number> = {
  '近 15 分钟': 15,
  '近 1 小时': 60,
  '近 3 小时': 180,
  '近 6 小时': 360,
  '近 24 小时': 1440,
  '近 7 天': 10080,
  '近 30 天': 43200,
};
const hints: Record<string, string> = {
  me: '查看当前授权与会话，管理登录密码',
  projects: '维护项目、环境与服务范围',
  policies: '管理当前项目的采集规则与数据保留策略',
  credentials: '按接入用途管理凭证、查看授权与轮换密钥',
  connect: '选择接入方式，复制 SDK 配置，验证首次上报',
  applications: '管理项目内的应用标识与采集状态',
  environments: '配置项目环境、默认选择和采集开关',
  debug: '查看最近 15 分钟的事件与拒绝样本',
  accounts: '查询账号归属、变更历史与组织成员，管理绑定关系',
  governance: '登记事件、定义属性并管理事件映射',
  members: '管理成员身份与项目访问范围',
  health: '检查实例就绪状态与配置版本',
  settings: '查看和维护平台级配置',
  jobs: '查看订阅报告、下载结果并管理后台任务',
  library: '查看已保存的指标口径，进入看板或复用定义',
  sql: '仅对当前环境执行授权查询',
  alerts: '设置触发条件与通知通道，验证投递',
  replays: '按用户、会话或异常定位录制',
};
function FetchProgress() {
  const active = useIsFetching();
  return active ? <div className="fetching" role="progressbar" aria-label="正在更新数据" /> : null;
}
function windowLabel(range: Range) {
  const from = new Date(range.from),
    to = new Date(range.to);
  const clock = (d: Date) => d.toLocaleTimeString('zh-CN', { hour12: false });
  const day = (d: Date) => d.toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' });
  return (
    day(from) +
    ' ' +
    clock(from) +
    ' – ' +
    (day(from) === day(to) ? '' : day(to) + ' ') +
    clock(to) +
    ' · ' +
    Intl.DateTimeFormat().resolvedOptions().timeZone
  );
}
function Workspace({ session, accept }: { session: Session; accept: (s?: Session) => void }) {
  const entry = sharedView(session, window.location.hash);
  const [projectId, switchProject] = useState(entry.project ?? ''),
    [env, switchEnv] = useState(entry.valid ? entry.environment : ''),
    [svc, switchService] = useState(entry.valid ? entry.service : '');
  const [location, setLocation] = useState({ page: entry.page, filters: entry.filters as Row });
  const memory = useRef(new Map<string, () => void>());
  const [mobile, menu] = useState(false);
  const [menuSpace, chooseSpace] = useState('');
  const [notice, notify] = useState('');
  const [beforeZoom, remember] = useState<{ preset: string; range: Range; auto: string }>();
  const guard = useRef<((event: PopStateEvent) => void) | null>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => notify(''), 2600);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!mobile) return;
    const trigger = menuButton.current;
    const wide = matchMedia('(min-width: 901px)');
    const close = () => menu(false);
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    const target =
      sidebar.current?.querySelector<HTMLButtonElement>('[aria-current=page]') ??
      sidebar.current?.querySelector<HTMLButtonElement>('button');
    target?.focus();
    wide.addEventListener('change', close);
    window.addEventListener('keydown', escape);
    return () => {
      wide.removeEventListener('change', close);
      window.removeEventListener('keydown', escape);
      trigger?.focus({ preventScroll: true });
    };
  }, [mobile]);
  const [blocked, block] = useState(entry.requested && !entry.valid);
  const [collapsed, collapse] = useState(
      () => localStorage.getItem('compact-navigation') === 'true',
    ),
    [dark, theme] = useState(localStorage.getItem('theme') === 'dark');
  useEffect(() => {
    localStorage.setItem('compact-navigation', String(collapsed));
  }, [collapsed]);
  const [search, find] = useState(false),
    [term, type] = useState(''),
    [custom, open] = useState(false);
  const [selectedPreset, presetChange] = useState(entry.valid ? '自定义' : ''),
    [week, updateWeek] = useState(lastWeek),
    [selectedRange, setRange] = useState(entry.valid ? entry.range : period(60)),
    [auto, tick] = useState('暂停刷新'),
    [error, fail] = useState<unknown>();
  const project = session.projects.find((p) => p.id === projectId) ??
    session.projects[0] ?? {
      id: '',
      name: '无项目',
      permissions: [],
      services: [],
      environments: [],
    };
  const environment = project.environments.includes(env) ? env : (project.environments[0] ?? '');
  const service = project.services.includes(svc) ? svc : '';
  const can = (...keys: string[]) =>
    keys.some((k) =>
      k === 'platform'
        ? session.platform
        : k === 'audit'
          ? session.platform && session.can_audit
          : project.permissions.includes(k),
    );
  const visible = groups.map(
    ([space, label, items]) =>
      [
        space,
        label,
        items.filter(
          ([key, , , , perm]) =>
            (!['sql', 'visitors'].includes(key) || can('read:events')) &&
            can(...perm.split(' ')) &&
            (!!project.id || ['projects', 'members', 'settings', 'audit', 'health'].includes(key)),
        ),
      ] as const,
  );
  const pages = visible.flatMap(([, , items]) => items);
  const me: Page = ['me', '个人安全', UserRound, Account, ''];
  const [page, label, , View] =
    location.page === 'me'
      ? me
      : (pages.find(([key]) => key === location.page) ??
        pages.find(([key]) => key === 'insights') ??
        pages.find(([key]) => key === 'overview') ??
        pages[0] ??
        me);
  const spaces = Array.from(
    new Set(visible.filter(([, , items]) => items.length).map(([space]) => space)),
  );
  const currentSpace =
    visible.find(([, , items]) => items.some(([key]) => key === page))?.[0] ?? spaces[0];
  const shownSpace = mobile && spaces.includes(menuSpace) ? menuSpace : currentSpace;
  function spaceBar(small: boolean) {
    return (
      <div
        className={'space-tabs ' + (small ? 'space-mobile' : 'space-wide')}
        role="group"
        aria-label="工作空间"
      >
        {spaces.map((space) => {
          const Icon = spaceIcons[space]!;
          return (
            <button
              key={space}
              aria-pressed={shownSpace === space}
              onClick={() => {
                if (small) chooseSpace(space);
                else if (space !== currentSpace)
                  go(visible.find(([s, , items]) => s === space && items.length)![2][0][0]);
              }}
            >
              <Icon size={16} />
              {space}
            </button>
          );
        })}
      </div>
    );
  }
  const analytical = View === Analytics;
  const filters = page === location.page ? location.filters : {};
  const grants = JSON.stringify([session.id, session.projects]);
  const drafts = useMemo(() => new Map<string, Row>(), [grants]);
  const defaultWeek = page === 'retention' && !selectedPreset;
  const maxDays = maxWindowDays(page, filters.tab);
  const shortened =
    Date.parse(selectedRange.to) - Date.parse(selectedRange.from) > maxDays * 86400000;
  const range = defaultWeek
    ? week
    : shortened
      ? period(maxDays * 1440, Date.parse(selectedRange.to))
      : selectedRange;
  const preset = defaultWeek ? completeWeek : shortened ? '自定义' : selectedPreset || '近 1 小时';
  const keepAnalysis = [
    'insights',
    'analytics',
    'metric',
    'funnel',
    'path',
    'retention',
    'pivot',
  ].includes(page);
  const scope = { environment, service: service || undefined };
  const request = requester(session, project.id, () => accept());
  const pause = () => tick('暂停刷新');
  const focus = useCallback((target: Range) => {
    tick('暂停刷新');
    presetChange('自定义');
    setRange(target);
  }, []);
  function zoom(target: Range) {
    remember((current) => current ?? { preset, range, auto });
    focus(target);
  }
  function go(name: string, values: Row = {}) {
    const key = crypto.randomUUID();
    const scroll = window.scrollY;
    const restore = () => {
      switchProject(project.id);
      switchEnv(environment);
      switchService(service);
      setLocation(location);
      setRange(selectedRange);
      presetChange(selectedPreset);
      pause();
      remember(beforeZoom);
      requestAnimationFrame(() => window.scrollTo(0, scroll));
    };
    if (memory.current.size >= 80) memory.current.delete(memory.current.keys().next().value!);
    memory.current.set(key, restore);
    const position = history.state?.position ?? 0;
    history.replaceState({ key, position }, '');
    history.pushState({ position: position + 1 }, '', '#' + name);
    block(false);
    fail(undefined);
    if (name !== page) remember(undefined);
    if (Object.keys(values).length) pause();
    if (name === 'debug') {
      if (values.environment && project.environments.includes(values.environment))
        switchEnv(values.environment);
      if (values.service && project.services.includes(values.service))
        switchService(values.service);
    }
    setLocation({ page: name, filters: values });
    find(false);
    menu(false);
    type('');
    window.scrollTo(0, 0);
  }
  function refresh() {
    if (defaultWeek) updateWeek(lastWeek());
    else if (presets[preset]) setRange(period(presets[preset]));
    void client.invalidateQueries();
  }
  async function profile() {
    accept(await request('console/session'));
  }
  async function logout() {
    try {
      await request('console/session', {}, 'DELETE');
      accept();
    } catch (e) {
      fail(e);
    }
  }
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('theme', dark ? 'dark' : 'light');
  }, [dark]);
  useEffect(() => {
    const pop = (event: PopStateEvent) => {
      if (guard.current) return guard.current(event);
      const restore = memory.current.get(history.state?.key);
      if (restore) {
        restore();
        return;
      }
      const view = sharedView(session, window.location.hash);
      block(view.requested && !view.valid);
      if (view.valid) {
        switchProject(view.project!);
        switchService(view.service);
        switchEnv(view.environment);
        focus(view.range);
      }
      setLocation({ page: view.page, filters: view.filters });
    };
    const shortcut = (e: KeyboardEvent) => {
      if (document.querySelector('.drawer, .expanded-chart')) return;
      if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        menu(false);
        find((v) => !v);
      }
    };
    window.addEventListener('popstate', pop);
    window.addEventListener('keydown', shortcut);
    return () => {
      window.removeEventListener('popstate', pop);
      window.removeEventListener('keydown', shortcut);
    };
  }, [session, focus]);
  const timed = !Object.hasOwn(hints, page);
  useEffect(() => {
    if (!timed || analytical || auto === '暂停刷新' || !presets[preset]) return;
    const timer = setInterval(
      () => {
        if (
          !document.hidden &&
          !document.querySelector('[role="dialog"]') &&
          !document.activeElement?.closest('.filters, .gridscroll, .tabletools')
        )
          setRange(period(presets[preset]));
      },
      parseInt(auto) * 1000,
    );
    return () => clearInterval(timer);
  }, [auto, preset, timed, analytical]);
  const nav = (
    <>
      <Logo />
      {spaceBar(true)}
      <nav aria-label="功能导航">
        {visible.map(
          ([space, group, items]) =>
            space === shownSpace &&
            items.length > 0 && (
              <section key={group}>
                <small>{group}</small>
                {items.map(([key, name, Icon]) => (
                  <button
                    key={key}
                    title={name}
                    aria-label={name}
                    aria-current={key === page ? 'page' : undefined}
                    onClick={() => go(key)}
                  >
                    <Icon size={17} />
                    <span>{name}</span>
                  </button>
                ))}
              </section>
            ),
        )}
      </nav>
      <button
        className="profile"
        title="个人安全"
        aria-label="个人安全"
        aria-current={page === 'me' ? 'page' : undefined}
        onClick={() => go('me')}
      >
        <b>{session.display_name[0]}</b>
        <span>
          {session.display_name}
          <small>{session.platform ? '平台管理员' : '项目成员'}</small>
        </span>
        <ChevronDown size={15} />
      </button>
    </>
  );
  return (
    <Context.Provider
      value={{
        session,
        drafts,
        project,
        scope,
        range,
        environment,
        service,
        can,
        go,
        request,
        focus,
        zoom,
        notify,
        guard,
        page,
        filters,
        select: switchService,
        refresh,
        pause,
        profile,
        logout,
      }}
    >
      <div className={'shell ' + (collapsed ? 'compact ' : '') + (mobile ? 'mobile' : '')}>
        {mobile && <button aria-label="关闭菜单" className="cover" onClick={() => menu(false)} />}
        <aside ref={sidebar} id="navigation">
          {nav}
        </aside>
        <main inert={mobile}>
          <button className="skip" onClick={() => document.querySelector('h1')?.focus()}>
            跳到页面内容
          </button>
          <header>
            <FetchProgress />
            <Button
              className="desktop"
              variant="ghost"
              size="icon"
              aria-label={collapsed ? '展开侧栏' : '折叠侧栏'}
              title={collapsed ? '展开侧栏' : '折叠侧栏'}
              aria-expanded={!collapsed}
              aria-controls="navigation"
              onClick={() => collapse(!collapsed)}
            >
              <PanelLeft />
            </Button>
            <Button
              className="mobileOnly"
              variant="ghost"
              size="icon"
              aria-label="菜单"
              ref={menuButton}
              aria-expanded={mobile}
              aria-controls="navigation"
              onClick={() => {
                chooseSpace(currentSpace);
                menu(!mobile);
              }}
            >
              <Menu />
            </Button>
            {spaceBar(false)}
            <div className="divide" />
            <select
              aria-label="项目"
              title={project.name}
              value={project.id}
              onChange={(e) => {
                client.clear();
                switchProject(e.target.value);
                switchEnv('');
                switchService('');
                go(
                  session.projects
                    .find((p) => p.id === e.target.value)
                    ?.permissions.includes('read:events')
                    ? 'insights'
                    : 'overview',
                );
              }}
            >
              {session.projects.map((p) => (
                <option value={p.id} key={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            {environment && (
              <select
                aria-label="环境"
                title={environment}
                className={/^(prod|production)$/i.test(environment) ? 'production-env' : ''}
                value={environment}
                onChange={(e) => {
                  switchEnv(e.target.value);
                  go(page, page === 'boards' ? filters : {});
                }}
              >
                {project.environments.map((id) => {
                  const info = project.environment_settings?.find((s) => s.id === id);
                  return (
                    <option key={id} value={id}>
                      {info?.name && info.name !== id ? info.name + ' · ' : ''}
                      {id}
                      {info?.disabled ? ' · 已停用' : ''}
                    </option>
                  );
                })}
              </select>
            )}
            <button
              className="search"
              aria-label="快速定位"
              title="快速定位 · Ctrl K / ⌘ K"
              onClick={() => find(true)}
            >
              <Search size={15} />
              <span>搜索页面或定位记录</span>
              <kbd>⌘ K</kbd>
            </button>
            {environment && can('read:events') && (
              <Inbox key={JSON.stringify([session.id, project.id, environment])} />
            )}
            <Button
              variant="ghost"
              aria-label="切换主题"
              title={dark ? '切换为浅色' : '切换为深色'}
              size="icon"
              onClick={() => theme(!dark)}
            >
              {dark ? <Sun /> : <Moon />}
            </Button>
            <Button
              variant="ghost"
              aria-label="退出"
              title="退出登录"
              size="icon"
              onClick={() => void logout()}
            >
              <LogOut />
            </Button>
          </header>
          <article data-page={page}>
            <div className="pagehead">
              <div className="page-title">
                <h1 tabIndex={-1}>{label}</h1>
                <small>
                  {timed && <CalendarDays size={13} />}
                  {timed ? windowLabel(range) : hints[page]}
                  {timed && shortened ? ' · 本页仅展示所选区间最后 ' + maxDays + ' 天' : ''}
                </small>
              </div>
              <div className="row scope-controls">
                {environment &&
                  !(page === 'boards' && filters.id) &&
                  ![
                    'members',
                    'environments',
                    'applications',
                    'credentials',
                    'projects',
                    'me',
                    'settings',
                    'policies',
                    'governance',
                    'health',
                    'audit',
                    'alerts',
                    'jobs',
                    'library',
                    'segments',
                    'accounts',
                    'project-report',
                    'sql',
                  ].includes(page) && (
                    <Choice
                      label="服务"
                      options={project.services}
                      value={service}
                      empty="全部服务"
                      onChange={(v) => {
                        switchService(v);
                        if (!keepAnalysis) go(page, analytical ? filters : {});
                      }}
                    />
                  )}
                {timed && (
                  <>
                    <Choice
                      label="时间范围"
                      options={[
                        ...(page === 'retention' ? [completeWeek] : []),
                        ...Object.keys(presets).filter((k) => presets[k] <= maxDays * 1440),
                        '自定义',
                      ]}
                      value={preset}
                      onChange={(v) => {
                        if (v === '自定义') open(true);
                        else if (v === completeWeek) {
                          remember(undefined);
                          updateWeek(lastWeek());
                          presetChange('');
                        } else {
                          remember(undefined);
                          presetChange(v);
                          setRange(period(presets[v]));
                        }
                      }}
                    />
                    <Button
                      variant="outline"
                      aria-label="自定义时间"
                      title="自定义时间"
                      size="icon"
                      onClick={() => open(true)}
                    >
                      <Clock />
                    </Button>
                    {beforeZoom && (
                      <Button
                        variant="outline"
                        aria-label="恢复时间范围"
                        title="恢复时间范围"
                        onClick={() => {
                          setRange(beforeZoom.range);
                          presetChange(beforeZoom.preset);
                          tick(beforeZoom.auto);
                          remember(undefined);
                        }}
                      >
                        <RotateCcw />
                        还原
                      </Button>
                    )}
                    {environment && (
                      <Button
                        variant="outline"
                        size="icon"
                        aria-label="复制脱敏链接"
                        title="仅包含页面或看板、项目、服务、环境和时间"
                        onClick={() => {
                          if (!navigator.clipboard) {
                            fail('当前浏览器无法访问剪贴板');
                            return;
                          }
                          void navigator.clipboard
                            .writeText(
                              window.location.origin +
                                window.location.pathname +
                                '#' +
                                page +
                                params({
                                  ...(page === 'boards' && filters.id
                                    ? { environment, id: filters.id }
                                    : scope),
                                  project: project.id,
                                  ...range,
                                }),
                            )
                            .then(() => notify('已复制当前时间范围的脱敏链接'))
                            .catch(fail);
                        }}
                      >
                        <Link2 />
                      </Button>
                    )}
                  </>
                )}
              </div>
              <div className="row page-actions">
                {timed && preset !== '自定义' && !analytical && (
                  <Choice
                    label="自动刷新"
                    value={auto}
                    onChange={tick}
                    options={['暂停刷新', '15 秒', '30 秒', '60 秒']}
                  />
                )}
                <Button
                  variant="ghost"
                  aria-label={t('action.language')}
                  title={t('action.language')}
                  size="sm"
                  onClick={() => toggleLocale()}
                >
                  {useLocale() === 'zh-CN' ? 'EN' : '中文'}
                </Button>
                <Button
                  variant="ghost"
                  aria-label="刷新数据"
                  title="刷新数据"
                  size="icon"
                  onClick={() => {
                    fail(undefined);
                    refresh();
                    void profile().catch(fail);
                  }}
                >
                  <RefreshCw />
                </Button>
              </div>
            </div>
            {!blocked && environment && can('read:events') && <CollectionAlert />}
            <Failure error={error} />
            {blocked ? (
              <p className="warn">链接的服务、权限或时间范围无效，请从侧栏选择可访问页面。</p>
            ) : (
              <Suspense fallback={<p>正在加载页面…</p>}>
                <View
                  accept={() => accept()}
                  key={JSON.stringify([
                    grants,
                    project.id,
                    environment,
                    keepAnalysis ? '' : service,
                    page,
                    filters,
                  ])}
                />
              </Suspense>
            )}
            {import.meta.env.VITE_TELEMETRY_DBIP === 'true' && (
              <small>
                <a href="https://db-ip.com" target="_blank" rel="noopener noreferrer">
                  IP Geolocation by DB-IP
                </a>{' '}
                ·{' '}
                <a
                  href="https://creativecommons.org/licenses/by/4.0/"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  CC BY 4.0
                </a>
              </small>
            )}
          </article>
        </main>
      </div>
      {notice && (
        <div className="toast" role="status">
          <Check size={17} />
          {notice}
        </div>
      )}
      {custom && (
        <Drawer
          name="自定义时间"
          desc={'使用本地时区，时间窗最多 ' + maxDays + ' 天。'}
          close={() => open(false)}
        >
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              const a = new Date(data.get('from') as string),
                b = new Date(data.get('to') as string);
              if (!(b > a) || b.getTime() - a.getTime() > maxDays * 86400000) {
                e.currentTarget.querySelector('input')!.setCustomValidity('时间范围无效');
                e.currentTarget.reportValidity();
                return;
              }
              zoom({ from: a.toISOString(), to: b.toISOString() });
              open(false);
            }}
            onInput={(e) => e.currentTarget.querySelector('input')!.setCustomValidity('')}
          >
            <div className="row">
              {['今天', '昨天', '本周至今', '本月至今'].map((label, index) => {
                const now = new Date();
                const from = new Date(now);
                from.setHours(0, 0, 0, 0);
                const to = index === 1 ? new Date(from) : now;
                if (index === 1) from.setDate(from.getDate() - 1);
                if (index === 2) from.setDate(from.getDate() - ((from.getDay() + 6) % 7));
                if (index === 3) from.setDate(1);
                if (+to <= +from || +to - +from > maxDays * 86400000) return null;
                return (
                  <Button
                    key={label}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      zoom({ from: from.toISOString(), to: to.toISOString() });
                      open(false);
                    }}
                  >
                    {label}
                  </Button>
                );
              })}
            </div>
            {(['from', 'to'] as const).map((k) => (
              <label key={k}>
                {k === 'from' ? '开始' : '结束'}
                <Input
                  type="datetime-local"
                  required
                  name={k}
                  defaultValue={new Date(
                    Date.parse(range[k]) - new Date(range[k]).getTimezoneOffset() * 60000,
                  )
                    .toISOString()
                    .slice(0, 16)}
                />
              </label>
            ))}
            <Button>应用时间</Button>
          </form>
        </Drawer>
      )}
      <CommandDialog
        open={search}
        onOpenChange={(v) => {
          find(v);
          if (!v) type('');
        }}
        title="快速定位"
        description="按页面或标识定位"
      >
        <CommandInput
          value={term}
          onValueChange={type}
          placeholder="输入页面、事件名、Trace ID、请求或用户 ID"
        />
        <CommandList>
          <CommandEmpty>未找到匹配项</CommandEmpty>
          {term.trim() && (
            <CommandGroup heading="精确定位">
              {term.trim().length <= 64 && pages.some(([key]) => key === 'events') && (
                <CommandItem
                  value={'name ' + term}
                  onSelect={() => go('events', { name: term.trim() })}
                >
                  按事件名称查明细 · {term.trim()}
                </CommandItem>
              )}
              {pages
                .filter(([key]) => ['traces', 'logs', 'events', 'errors', 'people'].includes(key))
                .map(([key, name]) => (
                  <CommandItem
                    key={key}
                    value={key + term}
                    onSelect={() =>
                      go(key, {
                        [key === 'traces'
                          ? 'trace_id'
                          : key === 'people'
                            ? 'user_id'
                            : 'request_id']: term.trim(),
                      })
                    }
                  >
                    {name} ·{' '}
                    {key === 'traces' ? 'Trace ID' : key === 'people' ? '用户 ID' : '请求 ID'} ·{' '}
                    {term.trim()}
                  </CommandItem>
                ))}
            </CommandGroup>
          )}
          <CommandGroup heading="页面">
            {pages.map(([key, name, Icon]) => (
              <CommandItem key={key} onSelect={() => go(key)}>
                <Icon />
                {name}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </CommandDialog>
    </Context.Provider>
  );
}
function App() {
  const [session, set] = useState<Session>(),
    [ready, done] = useState(false);
  function accept(next?: Session) {
    if (!next || session?.id !== next.id || session?.revision !== next.revision) client.clear();
    set(next);
  }
  useEffect(() => {
    document.documentElement.classList.toggle('dark', localStorage.getItem('theme') === 'dark');
    void requester()('console/session')
      .then(set)
      .catch(() => set(undefined))
      .finally(() => done(true));
  }, []);
  useEffect(() => {
    if (!session) return;
    const timer = setTimeout(
      () => {
        client.clear();
        set(undefined);
      },
      Math.max(0, Date.parse(session.expires_at) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [session]);
  if (ready && session && !session.must_change)
    return <Workspace session={session} accept={accept} />;
  return <LoginScreen ready={ready} session={session} accept={accept} />;
}
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}>
    <App />
  </QueryClientProvider>,
);
