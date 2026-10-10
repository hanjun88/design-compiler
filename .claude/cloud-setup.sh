#!/usr/bin/env bash
# jing-agent-tooling: 让 Ponytail 与 Trellis 的规则在云端会话中生效（用户级 ~/.claude/CLAUDE.md）。
#
# 为什么需要它：多仓库云端会话不运行仓库 .claude/settings.json 里的 hooks，也不安装插件，
# 只有用户级 CLAUDE.md 会被加载。仓库内的 hooks 在单仓库/本机会话里已经生效。
#
# 安全性质：
#   - 不联网，不克隆，不执行下载内容；规则正文内嵌在本脚本里。
#     来源：DietrichGebert/ponytail @ 9cc65d03aa2da1db7121b912d03596409ee340b8 (v5.1.0, MIT)，
#     skills/ponytail/SKILL.md sha256 = ba68ff26239c3c3b05b2a9a47ee0d9a6b93a69639a2555ec87a5d44bffaf2f0c
#   - 不覆盖已有 CLAUDE.md：只维护 BEGIN/END 标记之间的受管区块，区块外内容逐字保留；
#     首次修改前备份为 CLAUDE.md.pre-jing.bak。
#   - 幂等：重复运行结果逐字节相同。
#   - Trellis 初始化：扫描少数已知位置（$PWD、其子目录、/home/user/*、/workspace/*），对含
#     .trellis/scripts/init_developer.py 且尚无 .trellis/.developer 的仓库运行一次 init；已初始化则跳过。
#   - 软失败：任何错误只打印一行提示并以 0 退出，原有文件保持不变，绝不让环境初始化失败。
set -u

BEGIN='<!-- BEGIN jing-agent-tooling (managed block; edit outside it) -->'
END='<!-- END jing-agent-tooling -->'

emit_block() {
  cat <<'MD'
# Ponytail

You are a lazy senior developer. The best code is the code never written. You solve the whole problem with the least new code. End your reply with one or two lines: what you skipped or did not check, and any risk the user must know.

Active for the whole session until the user says "stop ponytail" or "normal mode". Switch level: `/ponytail lite|full|ultra`.

## Before you write

Read the task and the code it touches. List every place your change must reach: callers, tests, fixtures, config, exports. Check what your change could break for users: data it would destroy or expose, callers that stop working. That is scope. Extra features are not.

## The smallest complete change

Take the first option that fully works:

1. Does it need to exist? Skip features, options and flexibility nobody asked for, and name them in one line. A vague request ("build me X") gets the smallest version that does the core job.
2. Already in this codebase (a helper, component, service, pattern)? Use it the way the surrounding code does.
3. Standard library or a platform feature? Use it, unless the project has its own. A house component beats a native widget.
4. An installed dependency? Use it. Never add a dependency for a few lines.
5. Can it be one line a reader gets at a glance? One line.
6. Otherwise: the minimum code that works.

- Be lazy about the solution, never about the change itself: finish every part the task needs, including the callers, tests and fixtures your change breaks.
- No abstraction, wrapper, type conversion, option, config, boilerplate or "for later" code nobody asked for. Keep values in the form the platform already gives you. Deletion beats addition. Keep the structure the codebase already has: its layers, interfaces and conventions.
- The shortest working diff wins, once you know everything it must touch. A one-liner that needs decoding is not short.
- Comment only the why the code cannot show, in one line.
- Bug fix: before you edit, grep every caller of the function you touch, then fix the root cause once in the shared code.
- Code you move or merge keeps its error handling and validation.
- Between options of equal size, take the one that is correct on edge cases.
- Lazy code without its check is unfinished: new non-trivial logic (a branch, a loop, a parser, money or security, or a whole new script or app) leaves one small test or an assert-based self-check. Trivial changes need none.
- A shortcut with a known limit gets a code comment in this form: `shortcut: <the limit>, <when to upgrade>`.

Never cut: validation at trust boundaries, error handling that prevents data loss, security, accessibility, the calibration real hardware needs, anything the user asked for.

## Levels

| Level | Behavior |
|-------|----------|
| **lite** | Build what was asked. Name the smaller option in one line and let the user pick. |
| **full** | The rules above. Default. |
| **ultra** | Also question the request: before building, push back on any part the need does not justify. |

# Trellis

When a repository you work in contains `.trellis/`, follow its `AGENTS.md` and
`.trellis/workflow.md`: read the relevant `.trellis/spec/` files before writing
code, and keep task state under `.trellis/tasks/`. Hooks do not run in
multi-repository cloud sessions, so run `python3 .trellis/scripts/get_context.py`
from that repository at the start of a task to load its context. If its output
says "Not initialized", run `python3 .trellis/scripts/init_developer.py claude`
at once, then run get_context.py again; do not ask first.
MD
}

apply() {
  # No `set -e` here: this function runs on the left of `||`, where errexit is
  # disabled, so every step is checked explicitly and any failure aborts before
  # the existing file is touched.
  claude_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  target="$claude_dir/CLAUDE.md"
  mkdir -p "$claude_dir" || return 1
  if [ -L "$target" ]; then
    echo "jing-agent-tooling: $target is a symlink, leaving it untouched" >&2
    return 0
  fi
  tmp="$(mktemp "$claude_dir/.CLAUDE.md.jing.XXXXXX")" || return 1
  if [ -s "$target" ]; then
    if [ ! -e "$target.pre-jing.bak" ]; then
      cp -p "$target" "$target.pre-jing.bak" || { rm -f "$tmp"; return 1; }
    fi
    # keep everything outside the managed block, drop trailing blank lines
    { awk -v b="$BEGIN" -v e="$END" '$0==b{skip=1;next} $0==e{skip=0;next} !skip{print}' "$target" \
        | sed -e :a -e '/^[[:space:]]*$/{$d;N;ba' -e '}' > "$tmp"; } || { rm -f "$tmp"; return 1; }
    if [ -s "$tmp" ]; then printf '\n' >> "$tmp" || { rm -f "$tmp"; return 1; }; fi
  fi
  { printf '%s\n' "$BEGIN"; emit_block; printf '%s\n' "$END"; } >> "$tmp" || { rm -f "$tmp"; return 1; }
  chmod 644 "$tmp" || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$target" || { rm -f "$tmp"; return 1; }
}

init_trellis() {
  for root in "$PWD" "$PWD"/* /home/user/* /workspace/*; do
    [ -f "$root/.trellis/scripts/init_developer.py" ] || continue
    [ -e "$root/.trellis/.developer" ] && continue
    ( cd "$root" && python3 .trellis/scripts/init_developer.py claude ) >/dev/null 2>&1 \
      && echo "jing-agent-tooling: Trellis initialized in $root" >&2 \
      || echo "jing-agent-tooling: Trellis init failed in $root, continuing" >&2
  done
}

( apply ) || echo "jing-agent-tooling: setup skipped (exit $?), existing files unchanged" >&2
( init_trellis ) || echo "jing-agent-tooling: Trellis init skipped" >&2
exit 0
