# gemi Documentation

**gemi** is a batteries-included, full-stack TypeScript web framework built on **Bun**, **Vite**, and **React 19** with server-side rendering. It ships everything a typical web application needs — class-based routing, a type-safe network layer, a Prisma-typed ORM, authentication and authorization, middleware, form validation, transactional email, background jobs, cron, object storage, and i18n — so you spend time on product code instead of wiring libraries together.

gemi is Laravel-inspired: an application is a **Kernel** owning a **container**, **service providers** register bindings into that container, runtime settings live in **`app/config/*.ts`**, routes are declared in **router classes**, request logic lives in **controllers**, and framework services are reached through **facades**. It is **not** Next.js — there is no file-based routing; every URL is mapped explicitly in a router.

> Runnable examples come from the `saas-starter` template (`templates/saas-starter`).

## When to use gemi

gemi is a strong fit for **B2B / SaaS apps** with many API endpoints and non-trivial business logic, where an integrated, type-safe front-to-back stack pays off. For static sites, blogs, or content-first e-commerce optimized for first paint, a static/SSG framework may fit better.

## Getting started

```bash
bunx create-gemi-app
# then:
cd my-app
mv .env.example .env
bunx prisma migrate deploy
bun dev
```

See **[Getting Started](./getting-started.md)** for requirements and a first route-and-view walkthrough.

## Documentation map

### Foundations
- **[Getting Started](./getting-started.md)** — install, scaffold, dev/build/start, your first route + view.
- **[Project Structure & the Kernel](./project-structure.md)** — the `app/` layout, the Kernel, the container, `app/config/*.ts`, service providers, and app bootstrap.
- **[Configuration](./configuration.md)** — `gemi.config.ts` (build config), `.env` handling, HTML compression, `app/preload.ts`, Vite config.
- **[CLI](./cli.md)** — `gemi dev`, `build`, `start`, `gemi migrate`, and the codegen/inspection commands.
- **[Upgrading](https://github.com/nstfkc/gemi/blob/main/UPGRADE.md)** — what to change per release, including the two silent breaks a Prisma-to-ORM port walks into. It lives at the repository root rather than in `docs/`, so this link leaves the documentation site.

### HTTP layer
- **[Routing](./routing.md)** — `ApiRouter` / `ViewRouter`, path params, groups, nesting, `resource()`.
- **[Controllers](./controllers.md)** — `Controller` / `ResourceController`, the `HttpRequest` API, request validation, `ValidationError`.
- **[Middleware](./middleware.md)** — the string DSL, built-in middleware, negation, and writing custom middleware.
- **[Sitemaps & robots.txt](./sitemaps-and-robots.md)** — `Sitemap` and `Robots` from `gemi/http`: serve `/sitemap.xml` (hreflang alternates, an index for large sites) and `/robots.txt`, and read another site's through `safeFetch`.
- **[MCP Server](./mcp.md)** — `McpRouter` tools for external MCP clients over Streamable HTTP: OAuth for hosted clients (`McpOAuthServer`) and API keys, scopes, consent, approval by elicitation, progress, files.

### Views & client
- **[Views & Layouts](./views-and-layouts.md)** — view components, server data binding, nested layouts, `Head`, breadcrumbs.
- **[Static Views & Islands](./static-views-and-islands.md)** — `.static()` views that are server-rendered and ship no client runtime, `island()` React components for their interactive parts, a static page's own layout and stylesheet.
- **[Bundle Stats](./bundle-stats.md)** — `gemi stats` / `gemi build --stats`: the initial JavaScript per route, budgets that fail CI, JSON and Markdown for PR diffs.
- **[Data Fetching](./data-fetching.md)** — `useQuery`, the mutation hooks, the `Query` prefetch facade, the type-safe RPC layer, and the TypeScript plugin that makes go-to-definition work on a route path.
- **[Forms](./forms.md)** — the `Form` component, surfacing validation errors, form status hooks.
- **[Navigation](./navigation.md)** — `Link`, `useNavigate`, `useParams`, `useSearchParams`, and the `Redirect` component vs. facade.
- **[Testing](./testing.md)** — `<Page>` from `gemi/testing`: mounting a view with route params, dictionaries, prefetched query data and a signed-in user. Route tests: `App.fetch` with a test `Kernel`, and `gemiRequestPlugin()` from `gemi/vitest`.
- **[Mobile Clients](./mobile-clients.md)** — `useChat` for iOS and Android: GemiChat (Swift) and `dev.gemijs.chat` (Kotlin) against the same agent routes, and `gemi ai:generate-client` for the agent's typed tools.
- **[AI Providers](./ai-providers.md)** — `OpenAIProvider`, `AzureOpenAIProvider`, and `FallbackProvider` chains: per-leg timeouts and reasoning, no fallback after output, per-leg usage, `from()` and `evalChain`.
- **[AI Agent Context](./ai-agent-context.md)** — a context per agent: `Agent.withContext<Ctx>()` types its tools' `ctx.context`, the controller's `context()` must build it (services injected in the constructor, passed to tools as functions), and sub-agents with another context are handed one with `ctx.runAgent(agent, { context })`.
- **[AI Generate](./ai-generate.md)** — `generate` and `ctx.generate`: one typed model call without tools, and its repair loop — `validate`, `attempts`, `feedback`, per-attempt and overall timeouts, summed and per-attempt usage, and the last rejected answer.
- **[AI Context Window](./ai-context-window.md)** — `contextWindow` and `prepareStep` (including a per-step reasoning effort): sending a long thread's latest turns, cut at turn starts in steps that keep the prompt cache hitting, summarising the turns left out (`compact`), and the turn helpers.
- **[AI Thread Store](./ai-thread-store.md)** — `DatabaseAgentStore`: threaded conversations in your database (SQLite, Postgres, MySQL), with regenerate, compaction summaries and a summary lock, plus `listThreads`, `getThread` and `deleteThread` for the app's own thread list, and tenant scopes (`forScope`, `storeScope`) with row-level security support.
- **[AI Background Jobs](./ai-background-jobs.md)** — `ctx.jobs.start` and `AgentJob`: a tool whose result reads `running` while a queued job works, and is replaced by the job's output when it settles.
- **[AI Memory](./ai-memory.md)** — notes agents keep across conversations: scopes declared on the agent and resolved per run (`memoryScopes()`), the `<memory>` block, the `remember` / `forget` / `recall` tools, `ctx.memory`, `AgentMemories` (list, edit, delete, export) and `DatabaseAgentMemoryStore`.
- **[AI Tool Approvals](./ai-tool-approvals.md)** — `requiresApproval` on a tool: never, always, or decided per call by a function given the call's input and the run's context, so "always allow" stays on the server; through `toAgentTools` and remote MCP elicitation.
- **[AI Tools That End the Run](./ai-tool-ends-run.md)** — `endsRun` on a tool: a successful call ends the run with an optional closing text, so the model isn't asked again just to confirm what the tool did.
- **[AI Tool Refusals](./ai-tool-refusals.md)** — `ToolRefusal`: a tool declining a call with a typed code and a message the model reads as a refusal, and `endRunOnRepeatedRefusal` to end the run when the same refusal comes twice.
- **[AI Tool Output for the Model](./ai-tool-model-output.md)** — `toModel` on a tool: the client gets the whole output, the model reads a smaller projection of it (`modelOutput`), such as a row count and the first rows.
- **[AI Evals](./ai-evals.md)** — `Eval.create`: cases × runs through a task, deterministic checks and LLM judges (with calibration), gates, pass rates and scores with 95% intervals, metered tokens and cost (`measureUsage`), and `Eval.compare` / `Eval.format` against a saved baseline.
- **[AI Usage and Cost](./ai-usage.md)** — `Usage.meter`, `ctx.meter` and `result.metered`: every model call of a run or a scope (steps, `generate`, images, sub-runs) priced at its own model's prices, costs that aren't model calls added under a label, totals by model and by label; usage limits (`usageLimits`) per run and per key, with `onUsage`.
- **[AI Skills](./ai-skills.md)** — `Skill.create` and `skills` on an agent: instructions the model loads on demand from the reserved `skills` namespace; skills for one run (`Agent.stream({ skills })`, `AgentController.skills()`), and how loaded skills are summarised.
- **[AI Prompt Files](./ai-prompts.md)** — `Prompt.render` from `gemi/ai`: Markdown prompts with `{{placeholders}}` and `{{> partials}}`, beside their agent or shared, cached in production.
- **[AI Server Turns](./ai-server-turns.md)** — `AgentController.startTurn`: an agent turn started from a queue job, a command or an MCP tool, run through the controller and stored on the thread like a chat turn; `AgentTurnError`, pending approvals, and where the run lives.
- **[AI Controller Hooks](./ai-controller-hooks.md)** — `defineAgentHooks` and `hooks`: one set of `authorizeRequest`, `runOwner`, upload and event hooks shared by several `AgentController`s, each extending gemi's directly; override order, `super`, and `req.state` between hooks.
- **[AI Voice](./ai-voice.md)** — realtime voice calls (`provider.realtime`: `createCall`, `sideband`, `hangup`, `clientSecret`) on OpenAI and Azure OpenAI, and voice in front of an agent: `this.voice(Controller)`, the `VoiceBridge` delegating to `startTurn`, and `useVoiceSession` from `gemi/ai/voice`; live transcription (transcription sessions with `gpt-live-transcribe`, `useLiveTranscription` with browser end-of-speech detection).

### Data
- **[ORM](./orm.md)** — the Prisma-typed, gemi-executed query layer: models, relations, ambient transactions, named connections, policies, soft deletes.
- **[Rows & Entities](./orm-rows-and-entities.md)** — plain objects by default, `track` + `save`, and `wrap`.

### Auth
- **[Authentication](./authentication.md)** — `app/config/auth.ts`, the user provider, sessions, magic links, OAuth, the `Auth` facade, and client auth hooks.
- **[Social connections](./social-connections.md)** — connection providers for publishing: `FacebookConnectionProvider` (Facebook Login for Business, long-lived user token, `pages()` with a Page token each), `LinkedInConnectionProvider` (OpenID + `w_member_social`, organization scopes, `organizations()`), `TikTokConnectionProvider` (Login Kit v2, `video.publish`/`video.upload`), `YouTubeConnectionProvider` (`youtube.upload`, offline access) and `XConnectionProvider` (PKCE, `tweet.write`, `media.write`); env names, redirect URIs, refresh and revoke per platform, typed profiles.
- **[Instagram](./instagram.md)** — "Sign in with Instagram" and "Connect Instagram": `InstagramOAuthProvider`, `InstagramConnectionProvider` (long-lived tokens, renewal, several accounts), publishing with `Instagram.for(connection)`, and Meta's signed deauthorize/data-deletion requests.
- **[Authorization](./authorization.md)** — role-based middleware and authorization errors.

### Services & facades
- **[Services](./services.md)** — your own singletons: `Service`, `boot()`, and constructor-default injection.
- **[Features](./feature-flags.md)** — features declared in `app/features` and switched on from the database: `defineFeature`, `when` targeting, deterministic rollouts, `useFeature`, the `Features` facade, and route gating.
- **[Facades](./facades.md)** — reference for `Auth`, `Redirect`, `Lang`, `Storage`, `Query`, `Url`, `Log`, `Meta`, `Cookie`, `Redis`, `Cache`.
- **[Cache](./cache.md)** — `Cache.remember(key, ttl, compute)`, tags flushed together, the memory and Redis stores.
- **[File Storage](./file-storage.md)** — the `Storage` facade, filesystem/S3 drivers, image optimization, the `Image` component.
- **[Email](./email.md)** — the `Email` class, jsx-email templates, the Resend driver, localization and scheduling.
- **[Jobs & Queues](./jobs-and-queues.md)** — defining and dispatching background `Job`s.
- **[Workflows](./workflows.md)** — durable multi-step `Workflow`s: steps, sleeps, signals, batches and cancel.
- **[Cron](./cron.md)** — scheduling recurring `CronJob`s.
- **[Browser Probes](./browser-probes.md)** — code for a headless browser's `page.evaluate` written as normal modules (`*.probe.ts`), bundled by gemi and run with typed arguments and result.
- **[Commands](./commands.md)** — one-off application commands run with `gemi run`.
- **[Events & Listeners](./events.md)** — `Event.dispatch(...)` fanning out to the listeners under `app/listeners`, inline or on the queue.
- **[Change Feeds](./change-feed.md)** — `ChangeFeed.publish` on a channel, an SSE route with `ChangeFeed.stream`, and `useSubscription` in the browser: other tabs and instances learn that something changed.
- **[Runs](./runs.md)** — `Runs.create`, `Runs.execute` in a job, `Runs.wait` / `subscribe` / `stream`: tracked background work with status, progress and a deadline, woken over the change feed instead of polled.
- **[Broadcasting](./broadcasting.md)** — `Broadcast.to(...).emit(...)` and `BroadcastEvent` to the channels a `ChannelRouter` declares, and `useChannel`, `useChannelInvalidate` and `useQuery({ live })` on the client: real-time hints over Bun WebSockets.
- **[Internationalization](./i18n.md)** — component-scoped dictionaries, `useTranslator`, `useLocale`, locale detection.

## Core concepts at a glance

| Concept | What it is | Where |
| --- | --- | --- |
| **Kernel** | Composition root: declares the app's `config` and `providers` | [project-structure](./project-structure.md) |
| **Container** | The `Application` every service is resolved from — `app(MailManager)` | [project-structure](./project-structure.md) |
| **Config slice** | `app/config/<name>.ts` — runtime settings and hooks for one subsystem | [project-structure](./project-structure.md) |
| **Service provider** | Registers bindings into the container (`register()` / `boot()`) | [project-structure](./project-structure.md) |
| **Service** | Your own singleton — async `boot()`, injected as a constructor default | [services](./services.md) |
| **Router** | Class declaring a `routes` object; routers nest | [routing](./routing.md) |
| **Controller** | Server logic behind a route; receives `HttpRequest` | [controllers](./controllers.md) |
| **Facade** | Static proxy to a container-resolved service | [facades](./facades.md) |
| **View** | Default-export React component rendered for a URL | [views-and-layouts](./views-and-layouts.md) |
| **RPC types** | The `RPC` / `ViewRPC` augmentation binding client hooks to your routes; ships with the package | [data-fetching](./data-fetching.md) |

## A few things that will bite you

These are the counter-intuitive rules worth knowing up front — each is covered in depth in its page.

- **Subsystem hooks are config callbacks, not provider methods.** `filterRecipients`, `onLogCreated`, `onSignUp`, `onRequestFail`, `detectLocale` and friends are plain properties on a config slice in `app/config/*.ts` — there is no provider to subclass and no `boot()` macro to override. This is a deliberate divergence from Laravel. See [Project Structure](./project-structure.md#hooks-are-config-callbacks-not-provider-methods).
- **`gemi.config.ts` is build config; `app/config/` is runtime config.** Similar names, unrelated files. `gemi.config.ts` configures Vite/Bun; `app/config/*.ts` configures framework services. See [Configuration](./configuration.md) and [Project Structure](./project-structure.md#configuration-appconfig).
- **A service provider registers bindings — it does not hold settings.** `register()` binds factories into the container and must not resolve anything; `boot()` runs after every provider has registered and may resolve freely. Settings live in config.
- **The `Redirect` facade works by throwing.** Never wrap `Redirect.to(...)` in `try/catch`; the framework catches the throw to perform the redirect, and wrapping it silently breaks it. (This is the server facade from `gemi/facades`, distinct from the client `<Redirect />` component.) See [Facades](./facades.md) and [Navigation](./navigation.md).
- **Two facades were renamed.** `I18n` is now `Lang` and `FileStorage` is now `Storage`; the methods on each are unchanged. See [Facades](./facades.md).
- **Middleware is a string DSL.** `auth`, `cache:...`, `rate-limit:N`, etc., and `-auth` *cancels* an inherited middleware. Most names (`admin`, `role:...`) are **app-registered aliases**, not built-ins. See [Middleware](./middleware.md).
- **The query hook is `useQuery`, not `useGet`.** Some app-level notes mention `useGet`; it does not exist in gemi. See [Data Fetching](./data-fetching.md).
- **Routing is explicit.** A view/controller file name has no relation to its URL — the mapping lives in a router. See [Routing](./routing.md).
- **There is nothing to generate for the typed network layer.** The `RPC` / `ViewRPC` augmentation ships inside the package and is derived from your routers by the compiler. Apps upgrading from 0.55 or earlier must delete their root `gemi.d.ts` and its `types` entry — see [UPGRADE.md](../UPGRADE.md). See [Data Fetching](./data-fetching.md).
