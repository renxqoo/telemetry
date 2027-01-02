# Telemetry CLI

Run `bun packages/cli/src/main.ts` with one of these commands:

- `logs list --environment production --level WARN` supports exact log levels and event context filters. Use `logs get` with environment, service, source and ID. Both require `read:logs`.
- `events list --environment production` or `errors list --environment production`, with HTTP exact filters as `--from`, `--to`, `--source`, `--service`, `--release`, `--request_id`, `--session_id`, `--device_id`, `--platform`, `--device_type`, `--os`, `--browser`, `--country`, `--region`, `--city`, and the endpoint-specific `--name`, `--trace_id`, `--user_id` or `--code`, `--fingerprint`.
- `events get --environment production --service web --source server --id <uuid>` or `errors get` with the same identity dimensions.
- `export --environment production --from <UTC-ms> --to <UTC-ms> --out /absolute/output.ndjson [--kind events|errors|logs] [--format ndjson|csv]`, with the same filters. Both the output and `<output>.manifest.json` are created exclusively with mode 0600. A partial export writes `complete: false` and exits 3; a complete traversal exits 0. The manifest states `live-pagination`, the received-time range, filter digest, format, count, and separate-snapshot/late-commit/retention limitations. It does not claim a strict point-in-time inventory.
- `import --file /absolute/events.ndjson --environment production --service api [--release 1.0.0] [--build_id b1] [--dry_run true] [--batch_size 20]` validates and batch-imports NDJSON events into `/v1/ingest/server` (or `?dry_run=true` for preflight validation without writing), computing exact 32 KiB envelope sizes, splitting duplicate event IDs across batches, and tallying real `accepted` (`stored`) vs `duplicate` (`already_present`) counts from `acknowledged`.
- `doctor` calls authenticated `GET /v1/doctor` and prints CLI/API version and current project, environment, service and permission scope. This endpoint requires a valid service token and does not return credentials.
- `symbolicate --input /absolute/error.json --build-dir /absolute/build` performs local source mapping and needs no token.

Event and trace exports finish only when the API returns `next_cursor: null`. A missing or blank cursor stops the export with exit code 3 and `complete: false`. Only previously validated pages count toward the output. Both exports keep the same project and received-time window across pages. Trace NDJSON validates the descending order of the entire page before writing it.

An `events` export can contain events and errors. An `errors` or `logs` export accepts only the selected signal. Each page must match the requested received-time window and filters. The first record fixes the project for the export. A mismatched range, record or signal stops the export before any row from that page is written.

Credentials come from injected `TELEMETRY_TOKEN` and comma-separated `TELEMETRY_ENDPOINTS`, or `--credentials /absolute/credentials.json` / `TELEMETRY_CREDENTIALS_FILE`. Credential files must be regular files owned by the current user with mode exactly 0600, containing `{ "token": "key_id.secret", "endpoints": ["https://telemetry.example"] }`. Injected fields override the corresponding file fields. Secrets cannot be passed as command parameters. HTTP is accepted only for loopback development endpoints; embedded URL credentials, query strings, fragments, non-root paths and redirects are rejected. Connection failures and HTTP 5xx rotate through the explicitly configured endpoints for at most one round. Unread error bodies are cancelled; HTTP 429 and other client errors do not rotate. At most eight controlled endpoints are accepted. Each attempt is bounded to 10 seconds and each JSON response to 8 MiB. Runtime failure exits 1, invalid arguments exit 2.

A local build directory contains `.telemetry-build.json` with `{ "service": "web", "release": "v1", "build_id": "build-a", "files": { "/app.js": "app.js.map" } }`. All three identity fields must exactly match the input event. Manifest entries are relative paths without empty, `.` or `..` components or backslashes. The build directory, manifest, map files and entry directory components must not be symlinks. The manifest is at most 1 MiB and each map at most 16 MiB; only regular files are accepted. The reader pins the selected build directory and each directory component, then validates and reads each artifact from one file descriptor. Concurrent path replacements cannot redirect reads outside the selected build directory. No network source maps are fetched.

Secure artifact reading supports Bun 1.4.4+ on Linux and macOS. Each symbolication uses one isolated instance of the current runtime with a 10-second total deadline; termination closes its handles, and the calling process keeps its working directory. Maps are read one at a time and shared frames use one parse per map. Frames with unknown line/column or no explicit map retain their original position. Protocol/source-map coordinates are line 1 and column 0, as verified with a hand-calculated mapping sample.

`runCli(argv, overrides?)` returns an exit status and accepts `stdout`, `stderr`, `env`, and `fetch` overrides. `symbolicateEvent(event, buildDirectory)` returns a cloned event with resolved local positions. These are the public test and embedding boundaries.

Trace commands require `read:traces`:

- `traces list --environment production` requests `/v1/spans`; each item is a span, not a trace aggregate. Exact filters are `service`, `trace_id`, `span_id`, `name`, `status_code`, `min_duration_ns`, `max_duration_ns`, plus `from`, `to`, `limit`, `cursor`.
- `traces get --environment production --id <32-hex-trace-id>` requests the authorized fragment of a trace. It accepts `service`, `from`, `to`, `limit`, `cursor` and returns `completeness: "unknown"`.
- Both support `--format json|ndjson`. JSON returns one page; NDJSON follows signed cursors even across short byte-limited pages. `get --format ndjson --out /absolute/trace.ndjson` creates a new file exclusively with mode 0600, writes incrementally, syncs and closes it. Traversal failure exits 3 and prints `complete:false`; full traversal exits 0 and prints `complete:true` to stderr. It does not buffer the whole trace or claim a cross-page snapshot.

Trace default range is the last 24 hours, maximum 7 days, filtered by received time with an exclusive upper bound. Supply explicit bounds for older traces or a recently committed span at the current millisecond. Responses are bounded to 8 MiB; invalid pages or non-advancing pagination fail. NDJSON traversal visits each cursor at most once, including a supplied `--cursor`. Trace credentials use the same protected inputs as event commands. Event list additionally accepts `span_id` with a valid `trace_id`.

Both formats check every span against the requested environment and any specified service, trace ID and span ID. Input IDs may use either case. Returned IDs must be lowercase hexadecimal strings. A detail page must identify the requested trace and report `completeness: "unknown"`. If these checks fail, the CLI discards that page and exits 1 for JSON or 3 for NDJSON.

## Offline session replay

The commands use the same protected credentials as other telemetry queries. Scope every request to one environment and service. Use `read:replays` for list, get and play. Deletion requires `delete:replays`. To allow browser recording, include `--allow_replay true` when creating the browser key. Add `--allow_visual_replay true` alongside it for [visual recording](../../docs/REPLAY.md). Both flags accept `false`. Omitted flags leave their fields out of the request.

```sh
bun packages/cli/src/main.ts keys create-browser --project <project-uuid> --environment production --service web --origins https://app.example.com --allow_replay true
bun packages/cli/src/main.ts replays list --environment production --service web --limit 20
bun packages/cli/src/main.ts replays get --environment production --service web --id <replay-uuid>
bun packages/cli/src/main.ts replays play --environment production --service web --id <replay-uuid> --out /absolute/replay.html
```

`list` returns one JSON page. Optional filters are `--session_id <uuid>` and `--user_id <id>`. Set `--limit` from 1 to 100 and pass a non-null `next_after` to `--after` for the next page. `get` returns one JSON page of up to 16 chunks. Pass a non-null `next_after_seq` to `--after_seq`, including zero. These JSON responses can contain identifiers.

`play` follows pages automatically. It checks the initial summary against every page, validates chunk and frame order and confirms that the final counts, duration and end state match. A changing recording or a gap stops the export before any file is created. Retry once recording is stable. A stable recording without an end marker produces a snapshot marked 未结束. A recording is limited to 512 chunks and 30 minutes.

Open the new HTML file in a browser. It runs offline with Simplified Chinese controls for playback, speed, seeking and jumping to individual events. It renders layouts, pointer movement, clicks, scrolling, navigation and page visibility. Visual recordings embed WebP frames that may show public text and images. Treat the file as sensitive. The export omits user, device, session and replay metadata. Choose an absolute `.html` path in a private directory. The CLI creates it exclusively with mode 0600 and refuses to overwrite existing files.

To delete a server recording, run `replays delete --environment production --service web --id <replay-uuid>`. Delete downloaded files separately.

## Product management, issue triage, alerting, analytics, and source maps

- `issues list --environment production [--service web] [--status open|resolved|ignored] [--release v1] [--code err] [--sort last_seen|count|first_seen] [--limit 50] [--cursor ...]`
- `issues get --environment production --fingerprint <fp> [--symbolicate true]`
- `issues resolve --environment production --fingerprint <fp> [--release v2]`, `issues ignore`, `issues reopen`
- `alerts list --environment production`, `alerts create --environment production --name <name> --kind new_issue|issue_regression|error_threshold|trace_latency|event_threshold|event_drop|audience_change|data_quality --channel-type webhook|feishu|dingtalk|slack --channel-url <url> [--channel-secret <sec>] [--source server|browser|all] [--service <svc>] [--event_name <ev>] [--threshold <n>] [--window <sec>] [--cooldown <sec>]`, `alerts test`, `alerts delete`, `alerts deliveries`. Rule responses show channel types and signing-secret status. Use your credential store for channel URLs when updating destinations. [Analysis alerts](../../docs/ANALYSIS-ALERTS.md) use `all` across the environment, with no service, event or threshold filter. Other alert rules default to `server`. Use `browser` or `all` to include browser signals. Change an existing rule with `PATCH /v1/alerts/rules/:id?environment=production`.
- `analytics timeseries --environment production [--granularity hour|day] [--from ...] [--to ...] [--service ...] [--event_name ...]`
- `analytics top --environment production [--kind events|errors|logs|spans] [--limit 20]`
- `analytics funnel --environment production --steps page_viewed,checkout_started [--window 3600] [--join_property order_id] [--group_by ctx.platform] [--filters '[...]']`
- `analytics query --environment production --metric count|unique_users|avg_per_user|distinct_count|sum|avg|min|max|p50|p95|p99 [--metric_property prop.amount] [--event_name pay] [--group_by prop.plan,user.tier] [--filters '[...]'] [--granularity minute|hour|day]`
- `analytics sql --environment production --sql "SELECT name, count(*) FROM telemetry_events GROUP BY 1" [--limit 1000] [--format json|csv] [--out /abs/result.csv]`
- `analytics path --environment production --anchor_event page_viewed [--direction forward|backward] [--mode event|route] [--anchor_route /home] [--max_steps 5] [--session_gap_seconds 1800]`
- `analytics sessions --environment production [--service web] [--source browser] [--group_by platform|device_type|os|browser|utm_source|release|country|region] [--limit 50]`
- `analytics distribution --environment production --event_name pay_order [--mode frequency|property] [--property amount] [--buckets 0,100,500]`
- `analytics interval --environment production --start_event view_item --end_event pay_order [--join_property order_id] [--window 86400] [--buckets_ms 0,1000,10000]`
- `analytics retention --environment production --cohort_event signup [--return_event purchase] [--periods 7]`
- `analytics breakdown --environment production --dimension platform|device_type|os|browser|route|release|country|region|city [--service web] [--source browser] [--kind event|error] [--event_name page_viewed] [--limit 20]`
- `users profile --environment production --id <user_id>` and `users timeline --environment production --id <user_or_device_id> [--from ...] [--to ...] [--order asc|desc] [--limit 100]`
- `diagnostics rejections --environment production [--service web] [--code invalid_event] [--limit 50]`
- `sourcemaps upload --service web --release 1.0.0 --build_id b1 --file_path /app.js --map /abs/app.js.map`, `sourcemaps upload-dir --service web --release 1.0.0 --build_id b1 --dir ./.next/static --url_prefix /_next/static [--delete_after_upload true]`, `sourcemaps list`, `sourcemaps delete`
- `projects list|create|get|update|delete` (`projects create` and `projects update` support `--browser_ip_quota '{"events_per_second":60,"burst":120}'`; `projects update` also supports `--redact_keys`, `--events`, `--events_file`, `--error_policy`) and `keys create-browser|revoke-browser|create-account|revoke-account` (require `admin:control`)

## Accounts and analytics

Use [accounts query and manage](../../docs/ACCOUNTS.md) for account lookup and changes. Supply one JSON object through `--spec` or `--spec_file`. The project commands also accept `--profile_rules` and `--profile_rules_file`. See [audiences](../../docs/AUDIENCES.md), [models](../../docs/BEHAVIOR-MODELS.md), [governance](../../docs/EVENT-GOVERNANCE.md) and [jobs](../../docs/ANALYTICS-JOBS.md) for supported options and examples.

## Account activity and analysis

See [activity](../../docs/ACTIVITY.md) for permission requirements, time anchors and examples. Use `users timeline --signals event,error,log,trace,replay` with `--cursor` for subsequent pages. Filter `replays list` by `--account_id` to resolve device history and current aliases. Use `replays locate --error_id <uuid>`, then `replays play --error_id <uuid> --out /absolute/replay.html` to open the matched position. Include the environment and service for all replay commands. Use `analytics retention` and `analytics path` with `--drilldown` JSON and optional `--async true --save_as name` to publish a membership snapshot. Project create and update accept `--page_events` JSON or `--page_events_file`.

## Operating analytics

CSV event exports include `page_key`, `content_id`, `page_view_id`, `tab_id`, `tab_seq` `geo_resolution`, `page_url` and `page_url_resolution`. Empty values indicate missing context.

Use `analytics preview` for a draft definition and `analytics migration` for an owned saved report. Supply the current revision for the draft and the current result version for the report. Follow the [migration procedure](../../docs/ANALYTICS-JOBS.md#历史报告和看板切换) before applying or sealing a change. The `growth` object in an unfiltered indicators report separates period revenue and registration cohort LTV by currency.

Use `analytics inventory`, `analytics pages`, `analytics visitors`, `analytics visits`, `analytics journey` and `analytics indicators` with `--environment` and `--spec`. The CLI sends the JSON body to the corresponding [analytics endpoint](../../docs/OPERATING-ANALYTICS.md). A visitor reference is scoped to the same principal, project, environment and time range. Detail queries require both `read:events` and `read:journeys`. Only pages and indicators support asynchronous reports. For inventory, set `sheet` to `events`, `metrics` or `differences`. When drilling into a page row, pass through its `page_key`, `content_id` and `mapping`, preserving null values. For content rows also pass the exact non-null `page_url`, including its encoding and trailing slash. Omit the URL for template rows.

```sh
telemetry analytics preview --environment test --spec '{"from":"2026-02-01T00:00:00.000Z","to":"2026-02-02T00:00:00.000Z","version":2,"expected_revision":4}'
telemetry analytics migration --environment test --spec '{"action":"preview","id":"7b6487f2-ac0f-42a1-a3fb-51cf71de6a63","version":1}'
telemetry analytics inventory --environment production --spec '{"from":"2026-02-01T00:00:00.000Z","to":"2026-02-02T00:00:00.000Z","time_field":"occurred_at"}'
telemetry analytics pages --environment production --spec '{"from":"2026-02-01T00:00:00.000Z","to":"2026-02-02T00:00:00.000Z","group_by":"content","page_key":"model"}'
telemetry analytics indicators --environment production --spec '{"from":"2026-02-01T00:00:00.000Z","to":"2026-02-02T00:00:00.000Z","goal":"paid"}' --async true --save_as daily_paid --interval_seconds 86400
```
