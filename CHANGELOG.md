# Changelog

## [2.2.0](https://github.com/natsumeaurlia/Tasklog/compare/v2.1.0...v2.2.0) (2026-12-08)


### Features

* **documents:** add Zenn-style preview toggle switch in editor header ([#22](https://github.com/natsumeaurlia/Tasklog/issues/22)) ([65e8100](https://github.com/natsumeaurlia/Tasklog/commit/65e8100be87b5e6027a0ac41af67a7711552213a))
* inline video preview in Markdown and HTTP Range for attachment downloads ([#25](https://github.com/natsumeaurlia/Tasklog/issues/25)) ([c84f3cf](https://github.com/natsumeaurlia/Tasklog/commit/c84f3cf0c2131e4884ebd9dc4584e8b735207b0e))


### Bug Fixes

* **csp:** remove remaining inline onclick handlers and adopt split-sidepanel-host in issues view ([#26](https://github.com/natsumeaurlia/Tasklog/issues/26)) ([902d626](https://github.com/natsumeaurlia/Tasklog/commit/902d626ef44648c905a6d8d9ee1db3d2e47b0d2e))

## [2.1.0](https://github.com/natsumeaurlia/Tasklog/compare/v2.0.0...v2.1.0) (2026-12-08)


### Features

* add client share, multi-assignees, notification controls, drafts, recurring cron, JP search, and built-in security defense ([#9](https://github.com/natsumeaurlia/Tasklog/issues/9)) ([1d95ae2](https://github.com/natsumeaurlia/Tasklog/commit/1d95ae23af01d4e19655c6a77867478310e0a4ef))

## 2.0.0 (2026-12-08)


### Features

* add a public API reference, the tasklog CLI and an MCP server ([8b6877c](https://github.com/natsumeaurlia/Tasklog/commit/8b6877c3fd2e60ca3ad2bce5bec0f2f079bc206e))
* add enterprise security, D1 optimization, and review fixes ([e180611](https://github.com/natsumeaurlia/Tasklog/commit/e1806118c6d45a55c8e4e0703ea73c5c719c43a2))
* give Tasklog its own look with a white sidebar, lighter badges and no default green ([#6](https://github.com/natsumeaurlia/Tasklog/issues/6)) ([9422094](https://github.com/natsumeaurlia/Tasklog/commit/9422094180ab5170ea2639a8283b5284b75db83e))
* initial Tasklog release ([3fc9b5f](https://github.com/natsumeaurlia/Tasklog/commit/3fc9b5f683831aca5210f6adf4813baee2d68a4d))
* make indigo the default theme ([0c32249](https://github.com/natsumeaurlia/Tasklog/commit/0c322496d276a8afcced8a796c33b9a5f4e72823))
* rebuild Tasklog in TypeScript on Void ([1c486b4](https://github.com/natsumeaurlia/Tasklog/commit/1c486b42ed87f6e26ff78ded89d8f080c53c84a1))
* show uncategorized issues on the project home, and rework the issue list ([14c111e](https://github.com/natsumeaurlia/Tasklog/commit/14c111e633cd6fc9e5a37b229a87e6b82abbf2c4))


### Bug Fixes

* convert webhooks saved under the old JSON format name ([4d26554](https://github.com/natsumeaurlia/Tasklog/commit/4d265545d71d06034ce23af5778fa3bb334bb744))
* keep dashboard project rows the same height on hover ([44f37e2](https://github.com/natsumeaurlia/Tasklog/commit/44f37e2cde896ad74765a74560b5c3fd47768eab))


### Performance Improvements

* code-split views, drop dayjs/woff, batch D1 queries, compact spec, and fix CI ([d836327](https://github.com/natsumeaurlia/Tasklog/commit/d8363274729e2b6be2cc081d92f3449fd6b0ffdb))
