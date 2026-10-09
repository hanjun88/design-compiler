# Vendored: Ponytail

- Source: https://github.com/DietrichGebert/ponytail
- Pinned commit: `9cc65d03aa2da1db7121b912d03596409ee340b8` (tag `v5.1.0`, plugin version 5.1.0)
- License: MIT (`LICENSE` in this directory)
- Local modifications: none to upstream files. `hooks/` and `skills/` are byte-identical to the pinned commit.
- Local addition: `package.json` (`{"type": "commonjs"}`). The hooks are CommonJS; without it a host package with `"type": "module"` (chinese-aesthetic-skill) makes Node load them as ESM and they crash with `require is not defined`.
- `.claude/skills/ponytail*/` are copies of `skills/ponytail*/` so the slash commands are discoverable as project skills.

## Why vendored instead of a marketplace plugin

A `ref: v5.1.0` marketplace entry points at a movable tag, and project-level
`extraKnownMarketplaces` are not registered in non-interactive (`claude -p`) or
untrusted-folder sessions (measured: "Skipping orphaned enabledPlugins entry
ponytail@ponytail: marketplace not registered"). Registering the hooks directly in
`.claude/settings.json` makes them load in every session that runs project hooks,
with content that is pinned by this repository's git history.

## Update procedure

1. Check out the new upstream commit, read the diff of `hooks/` and `skills/`.
2. Replace the files here, update the commit above and the manifest below.
3. Review in a PR. Do not point anything at a movable tag.

## File manifest (sha256)

```
fb1bc6909ac3ef82d5c22106e32ef682b0cff66788fa915fb9b53b15c9d2f3ab  LICENSE
c04886987862453f261c8fdbee44edb127a6b4a42ebd0f446cd442e32936528f  hooks/ponytail-activate.js
41785dd35ebfcdb595d987ab06f8da1e1284e1435fc57ef6c503cffa071a4b62  hooks/ponytail-config.js
36521752b3444ef8daa823edaa996170e6af2cd45c82193644acb3a42f3395f4  hooks/ponytail-instructions.js
e810d20216423a92651c3b07dcf9ae3f7f9c5998ddf0dfb946382489e6b616dd  hooks/ponytail-map.js
3f54606cfca65828a8389169b432a5338eec58676a4f044d0693319f657b14ea  hooks/ponytail-mode-tracker.js
6c53f246ad71c33ee651cd552e23078c04c22a4bddc29d39e5eedb3499d9f1b9  hooks/ponytail-runtime.js
8da045eb96b5b919655bf4c12abfc7e5163af29b62b97ccaf633b75099390315  hooks/ponytail-subagent.js
8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a  package.json
ba68ff26239c3c3b05b2a9a47ee0d9a6b93a69639a2555ec87a5d44bffaf2f0c  skills/ponytail/SKILL.md
2b3223a02c386d1263e1b08343cb8eb3a53e444cdafb1d79e26c8ec2a8fcad28  skills/ponytail-audit/SKILL.md
63168f0e1475affb1211bc004261aa51a037f79e484571aae484bf27fe4d17c2  skills/ponytail-debt/SKILL.md
60e05eaf65e8e404c8975a944eda9d3ed4ae3345478b3550b0e74570982c187e  skills/ponytail-gain/SKILL.md
2927276bc9c10221ce8bcf80adb798db130cd70eb33a95db91ab3a0d105f5109  skills/ponytail-help/SKILL.md
33fe4ebe22a460924e5d4a261e223df22e409cc94ab76182bee9fb91a3ef022e  skills/ponytail-review/SKILL.md
```
