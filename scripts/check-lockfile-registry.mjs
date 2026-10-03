/**
 * check-lockfile-registry.mjs — 校验 package-lock.json 的 registry 主机不变量
 *
 * 不变量：所有 npm registry tarball 的 `resolved` 主机必须为 registry.npmjs.org。
 *
 * 背景：npm 把 `resolved` 写成当次解析所用 registry 的主机（metadata 里的
 * dist.tarball）。因此在配置了第三方镜像的机器上执行 `npm install <pkg>` 等
 * 会重新解析依赖的命令，会把该机器特定的镜像主机写回 lockfile，使其他环境
 * 的默认 `npm ci` 依赖一个可能不可达的主机。
 *
 * 规范主机写法不影响开发者自己的出口：npm 默认 `replace-registry-host=npmjs`
 * 会在取包时把 registry.npmjs.org 替换为调用方配置的 registry，故 lockfile
 * 保持规范、传输仍可走镜像。
 *
 * 本脚本是 **detector / validator**，不是自动强制机制 —— 它不会阻止回流发生，
 * 只在被调用时暴露。
 *
 * 用法：
 *   node scripts/check-lockfile-registry.mjs                # 只读校验
 *   node scripts/check-lockfile-registry.mjs --fix          # 仅规范化主机
 *   node scripts/check-lockfile-registry.mjs --lockfile <p> # 指定 lockfile
 *
 * 退出码：
 *   0  合规（--fix 下为修复后合规）
 *   1  存在非规范 registry 主机
 *   2  存在无法可靠分类的 `resolved`（fail-closed，不做任何修复）
 *   3  用法或读写错误
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const CANONICAL_HOST = 'registry.npmjs.org';

/** npm registry tarball 路径形状： /<pkg>/-/<file>.tgz 或 /@scope/<pkg>/-/<file>.tgz */
const REGISTRY_TARBALL_PATH = /^\/(?:@[^/]+\/)?[^/]+\/-\/[^/]+\.tgz$/;

/** 明确属于「非 registry 合法来源」的前缀，按 npm lockfile 语义，恒不改写 */
const NON_REGISTRY_PREFIXES = [
  'git+', 'git:', 'github:', 'gist:', 'bitbucket:', 'gitlab:',
  'file:', 'link:', 'workspace:', 'npm:', 'portal:',
];

function parseArgs(argv) {
  const opts = { fix: false, lockfile: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--fix') opts.fix = true;
    else if (a === '--lockfile') opts.lockfile = argv[++i] ?? null;
    else if (a === '--help' || a === '-h') opts.help = true;
    else return { error: `未知参数：${a}` };
  }
  return opts;
}

/**
 * 收集 lockfile 中所有 `resolved` 字段。
 * 同时遍历 v3 的 `packages` 与 v1/v2 的 `dependencies`（含嵌套），
 * 以免因 lockfileVersion 差异漏检。
 */
function collectResolved(lock) {
  const found = [];

  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (entry && typeof entry.resolved === 'string') {
      found.push({ location: `packages/${key || '<root>'}`, value: entry.resolved, entry });
    }
  }

  const walkDeps = (deps, prefix) => {
    for (const [name, entry] of Object.entries(deps ?? {})) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.resolved === 'string') {
        found.push({ location: `${prefix}/${name}`, value: entry.resolved, entry });
      }
      if (entry.dependencies) walkDeps(entry.dependencies, `${prefix}/${name}/dependencies`);
    }
  };
  walkDeps(lock.dependencies, 'dependencies');

  return found;
}

/**
 * 分类单个 `resolved` 值。
 * 返回 kind：
 *   CANONICAL      —— registry tarball，主机已规范
 *   NON_CANONICAL  —— registry tarball，主机非规范（违规，可修复）
 *   NON_REGISTRY   —— 合法的非 registry 来源（跳过，恒不改写）
 *   UNCLASSIFIED   —— 无法可靠判定（fail-closed）
 */
function classify(value) {
  if (NON_REGISTRY_PREFIXES.some((p) => value.startsWith(p))) {
    return { kind: 'NON_REGISTRY', reason: '非 registry 来源前缀' };
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    return { kind: 'UNCLASSIFIED', reason: '不是可解析的 URL，且无已知非 registry 前缀' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { kind: 'NON_REGISTRY', reason: `非 http(s) 协议：${url.protocol}` };
  }

  if (!REGISTRY_TARBALL_PATH.test(url.pathname)) {
    return { kind: 'NON_REGISTRY', reason: 'http(s) URL 但不是 registry tarball 路径形状' };
  }

  return url.host === CANONICAL_HOST
    ? { kind: 'CANONICAL', url }
    : { kind: 'NON_CANONICAL', url };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    console.error(opts.error);
    return 3;
  }
  if (opts.help) {
    console.log('用法：node scripts/check-lockfile-registry.mjs [--fix] [--lockfile <path>]');
    return 0;
  }

  const lockPath = resolve(opts.lockfile ?? resolve(import.meta.dirname, '..', 'package-lock.json'));

  let raw;
  try {
    raw = readFileSync(lockPath, 'utf8');
  } catch (e) {
    console.error(`无法读取 lockfile：${lockPath}\n${e.message}`);
    return 3;
  }

  let lock;
  try {
    lock = JSON.parse(raw);
  } catch (e) {
    console.error(`lockfile 不是合法 JSON：${lockPath}\n${e.message}`);
    return 3;
  }

  console.log('=== lockfile registry 主机校验 ===');
  console.log(`lockfile: ${lockPath}`);
  console.log(`lockfileVersion: ${lock.lockfileVersion ?? '(未声明)'}`);
  console.log(`canonical host: ${CANONICAL_HOST}`);

  const entries = collectResolved(lock);
  const buckets = { CANONICAL: [], NON_CANONICAL: [], NON_REGISTRY: [], UNCLASSIFIED: [] };
  for (const item of entries) {
    const c = classify(item.value);
    buckets[c.kind].push({ ...item, ...c });
  }
  // 确定性：按 location 的 ASCII 码位排序
  const byLocation = (a, b) => (a.location < b.location ? -1 : a.location > b.location ? 1 : 0);
  for (const k of Object.keys(buckets)) buckets[k].sort(byLocation);

  console.log(
    `\nresolved 总数 ${entries.length}：` +
      `canonical ${buckets.CANONICAL.length}、` +
      `非规范 ${buckets.NON_CANONICAL.length}、` +
      `非 registry 来源 ${buckets.NON_REGISTRY.length}、` +
      `无法分类 ${buckets.UNCLASSIFIED.length}`,
  );

  if (buckets.NON_REGISTRY.length > 0) {
    console.log('\n跳过的非 registry 来源（恒不改写）：');
    for (const v of buckets.NON_REGISTRY) console.log(`  - ${v.location}: ${v.value}  [${v.reason}]`);
  }

  // fail-closed：有任何无法分类的来源，就不做修复、不判通过
  if (buckets.UNCLASSIFIED.length > 0) {
    console.error(`\nFAIL_CLOSED —— ${buckets.UNCLASSIFIED.length} 个 resolved 无法可靠分类：`);
    for (const v of buckets.UNCLASSIFIED) console.error(`  - ${v.location}: ${v.value}  [${v.reason}]`);
    console.error('\n未做任何修复。请人工判定这些来源的语义后再处理。');
    return 2;
  }

  if (buckets.NON_CANONICAL.length === 0) {
    console.log('\nPASS —— 所有 registry tarball 主机均为 canonical。');
    return 0;
  }

  console.error(`\nviolation count: ${buckets.NON_CANONICAL.length}`);
  for (const v of buckets.NON_CANONICAL) {
    console.error(`  - ${v.location}`);
    console.error(`      actual   : ${v.value}`);
    console.error(`      host     : ${v.url.host}`);
    console.error(`      expected : ${CANONICAL_HOST}`);
  }

  if (!opts.fix) {
    console.error('\nFAIL —— lockfile 含非 canonical registry 主机。');
    console.error('修复：npm run check:lockfile -- --fix');
    return 1;
  }

  // --fix：只改写 host（hostname + port），protocol / pathname / search / hash 一律保留。
  // 注意：赋值 URL.host 时若给定值不含端口，原端口会被保留（WHATWG 行为），
  // 故须显式清空 port，否则镜像的端口会残留成 registry.npmjs.org:<port>。
  let fixed = 0;
  const nonHttps = [];
  for (const v of buckets.NON_CANONICAL) {
    const u = new URL(v.value);
    u.hostname = CANONICAL_HOST;
    u.port = '';
    v.entry.resolved = u.toString();
    fixed++;
    if (u.protocol !== 'https:') nonHttps.push(`${v.location}: ${u.toString()}`);
  }

  try {
    const trailingNewline = raw.endsWith('\n') ? '\n' : '';
    writeFileSync(lockPath, JSON.stringify(lock, null, 2) + trailingNewline);
  } catch (e) {
    console.error(`写入 lockfile 失败：${e.message}`);
    return 3;
  }

  // 修复后重新读取并复验
  const reRaw = readFileSync(lockPath, 'utf8');
  const reEntries = collectResolved(JSON.parse(reRaw));
  const remaining = reEntries.filter((i) => classify(i.value).kind === 'NON_CANONICAL');

  console.log(`\nfixed_count: ${fixed}`);
  console.log(`remaining_violations: ${remaining.length}`);
  if (nonHttps.length > 0) {
    console.log('\n注意：以下条目主机已规范，但协议非 https（按契约未改写 protocol）：');
    for (const line of nonHttps) console.log(`  - ${line}`);
  }

  if (remaining.length > 0) {
    console.error('\nFAIL —— 修复后仍存在违规项：');
    for (const r of remaining) console.error(`  - ${r.location}: ${r.value}`);
    return 1;
  }

  console.log('\nPASS —— 修复后所有 registry tarball 主机均为 canonical。');
  return 0;
}

process.exit(main());
