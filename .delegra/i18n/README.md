# Delegra UI localization

This directory owns the Delegra-specific Simplified Chinese catalog and the
build-time adapter. It is intentionally separate from the upstream
`ui/src/i18n/locales/*.json` registry: that registry validates the same key set
across dozens of locale files, while Delegra needs one source-text-keyed catalog
that can change on every upstream release without touching those files.

## Runtime model

- `locales/zh-CN.json` maps an exact English display string to its Chinese copy.
- `runtime.ts` provides the display-only translator and locale persistence. It
  never reads or writes application data, prompts, or API payloads.
- `vite-plugin.mjs` wraps standalone JSX text and a small set of display-only
  attributes with `delegraT(...)`. Unknown keys return the original English.
- Production builds default to `zh-CN`; development runs and builds with
  `NODE_ENV=test` default to `en`. Set `DELEGRA_DEFAULT_LOCALE=en` or `zh-CN` to
  override the build default.
- A signed-in user can switch languages from the account menu. The preference
  is stored locally under `delegra.locale`, and the page reloads so formatting
  and layout are rebuilt under the new `<html lang>`.

## Translation boundary

Only display copy belongs in the catalog: navigation, labels, buttons, empty
states, help text, and accessibility text. Never translate or route locale
strings through prompts, agent messages, task content, tool calls, approvals,
API fields, stored enum values, logs, code samples, or adapter configuration.

The build transform only handles safe static JSX text and attributes such as
`label`, `placeholder`, `title`, `alt`, and `aria-label`. It deliberately skips
mixed text/expression sentences, `code`/`pre` blocks, tests, fixtures, and design
artifacts. Dynamic copy must call `delegraT` explicitly at its render site; do
not translate whole data objects or shared constants that may also feed logic or
agent-visible paths.

Use a context override for ambiguous one-word messages:

```json
{
  "contexts": {
    "agent": {
      "Open": "开启"
    }
  }
}
```

```ts
delegraT("Open", { context: "agent" })
```

Interpolated messages use `{{name}}` placeholders and pass values explicitly:

```ts
delegraT("Assigned to {{name}}", { values: { name } })
```

## Checks

```sh
node .delegra/i18n/check.mjs
node .delegra/i18n/check.mjs --details
pnpm --filter @paperclipai/ui exec vitest run \
  src/i18n/delegra.test.ts src/i18n/delegra-plugin.test.ts
```

The check validates locale/schema, interpolation parity, executable/HTML/URL
content, length limits, and orphaned source strings. Missing translations do
not fail the build: they remain English and are reported as coverage. After an
upstream upgrade, `--details` lists the new untranslated strings; a removed or
renamed upstream string fails as an orphan so the catalog does not silently
accumulate stale copy.

## Glossary

| English | Chinese |
| --- | --- |
| Organization | 组织 |
| Agent | 智能体 |
| Task | 任务 |
| Project | 项目 |
| Routine | 例行任务 |
| Artifact | 产物 |
| Workspace | 工作区 |
| Skill | 技能 |
| Inbox | 收件箱 |
| Decision | 决策 |
| Budget | 预算 |
| Cost | 成本 |
| Credits | 抵扣 |
| Debits | 扣款 |

Keep product names, model names, protocol names, identifiers, and code unchanged.
