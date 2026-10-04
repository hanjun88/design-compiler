/**
 * Patch Engine — RFC 6902 AST-to-AST 语义转译器
 *
 * 将 RawDesignIR（经 G1 净化）经由审美语法规则包（grammar-rules.json）
 * 转换为 ValidatedDesignIR。
 *
 * 流水线：
 *   Rule Evaluator → Mutation Planner → Collision Resolver → Deterministic Sorter
 *   → RFC 6902 Applier → Audit & Scoring
 *
 * 核心约束：
 * - 100% 纯函数幂等性，严禁外部副作用
 * - 补丁按 audit.ruleId ASCII 码位升序排序（PATCH DETERMINISM，不依赖运行环境 locale）
 * - 同一 targetPath 的多条规则由显式 priority 裁决，而非排序副产品（COLLISION POLICY）
 * - 裁决结果（胜者/落败者/理由）作为 auditReport.collisionResolutions 暴露，
 *   使被压住的规则可被观测；落败补丁仍不进入 patches / mutationsApplied / violations
 * - 被 replace/add 变更的度量参数标记为 grammar-derived
 * - ValidatedDesignIR 严禁注入自身 hash（Hash Flow Contract）
 * - sourceRef.rawIRHash 严格透传
 */

import type {
  RawDesignIR,
  ValidatedDesignIR,
  ValidatedSceneGraph,
  RFC6902Op,
  AuditMetadata,
  CollisionResolution,
  CollisionResolutionReason,
} from "./contracts";
import { JsonPointerResolver } from "./json-pointer";
import { ScoringEngine, type RuleEvaluationInput, type ComplianceScoringWeights } from "./scoring";
import { CompilerError, CompilerErrorCode } from "./error-codes";
import { deepEqual } from "./deep-equal";

// ============================================================================
// Grammar Rule Pack 类型
// ============================================================================

export interface GrammarRuleCondition {
  operator: "<" | ">" | "<=" | ">=" | "==" | "!=" | "between" | "not_between";
  value: number | string | boolean | [number, number];
}

export interface GrammarRuleMutation {
  op: "replace" | "add" | "remove";
  value?: unknown;
}

export interface GrammarRulePatch {
  op: "replace" | "add" | "remove";
  path: string;
  value?: unknown;
}

export interface GrammarRule {
  ruleId: string;
  principle: string;
  category: "composition" | "lighting" | "color" | "materials";
  targetPath: string;
  condition: GrammarRuleCondition;
  mutation: GrammarRuleMutation;
  /** 可选：多补丁模式。若存在且非空，优先于单 mutation 字段 */
  patches?: GrammarRulePatch[];
  /** 可选：英文描述，用于审计与文档 */
  description?: string;
  /**
   * 可选：同一写入路径发生碰撞时的显式业务优先级。
   * 缺省 0（向后兼容）。数值大者胜出；最高优先级并列且写入值不同 → PATCH_ORDER_VIOLATION。
   * severity 表示审计风险等级，不参与此裁决。
   */
  priority?: number;
  severity: "P0_CRITICAL" | "P1_WARNING" | "P2_INFO";
  reason: string;
}

export interface GrammarRulePack {
  packName: string;
  version: string;
  description: string;
  rules: GrammarRule[];
}

// ============================================================================
// 内部类型
// ============================================================================

interface RuleEvaluationResult {
  rule: GrammarRule;
  triggered: boolean;
  originalValue?: unknown;
  targetFound: boolean;
}

/** resolveCollisions 的完整返回：胜出补丁与裁决记录一同产出，避免外部可变收集器 */
interface CollisionResolutionResult {
  winners: RFC6902Op[];
  resolutions: CollisionResolution[];
}

interface ApplyStats {
  mutationsApplied: number;
  testsPassed: number;
  testsFailed: number;
  violations: Array<{
    ruleId: string;
    severity: "P0_CRITICAL" | "P1_WARNING" | "P2_INFO";
    actionTaken: "MUTATED" | "TESTED" | "REJECTED_ERROR";
    message: string;
  }>;
  ruleInputs: RuleEvaluationInput[];
}

// 默认合规分权重（与 ScoringEngine 分类一致）
const DEFAULT_WEIGHTS: ComplianceScoringWeights = {
  composition: 0.35,
  lighting: 0.25,
  color: 0.20,
  materials: 0.20,
};

/** 参与路径碰撞裁决的写入类操作 */
const COLLIDABLE_OPS: ReadonlySet<RFC6902Op["op"]> = new Set(["replace", "add", "remove"]);

/** ASCII 码位比较，跨 locale 确定性（localeCompare 依赖环境排序规则，不可用于契约） */
function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ============================================================================
// PatchEngine 核心类
// ============================================================================

export class PatchEngine {
  constructor(private readonly grammar: GrammarRulePack) {}

  /**
   * 执行语法评估、补丁应用与 AST 编译
   * 纯函数幂等，不修改输入 rawIR
   */
  public compile(rawIR: RawDesignIR): ValidatedDesignIR {
    // 1. 评估规则，收集候选变更
    const evaluations = this.evaluateRules(rawIR);

    // 2. 构建补丁
    const candidatePatches = this.buildPatches(evaluations);

    // 3. 同路径碰撞裁决（COLLISION POLICY）——落败补丁在应用前被剔除。
    //    裁决记录与胜出补丁一同返回：失败时整体抛出，不留半截审计。
    const { winners: patches, resolutions: collisionResolutions } =
      this.resolveCollisions(candidatePatches);

    // 4. 确定性排序（PATCH DETERMINISM）
    const sortedPatches = this.sortPatches(patches);

    // 5. 从 rawIR 构建 ValidatedSceneGraph 副本（P0 物理同构，结构一致）
    const sceneGraph = this.buildSceneGraph(rawIR);

    // 6. 应用 RFC 6902 补丁
    const stats = this.applyPatches(sceneGraph, sortedPatches);

    // 7. 计算合规分
    const complianceScore = ScoringEngine.computeComplianceScore(
      stats.ruleInputs,
      DEFAULT_WEIGHTS,
    );

    // 8. 组装 ValidatedDesignIR
    return {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      meta: {
        grammarPack: this.grammar.packName,
        grammarVersion: this.grammar.version,
        compiledAt: new Date().toISOString(),
      },
      sourceRef: {
        rawIRHash: rawIR.provenance.rawIRHash,
        rawSchemaVersion: "1.0.0",
      },
      patches: sortedPatches,
      validated: sceneGraph,
      auditReport: {
        rulesEvaluated: this.grammar.rules.length,
        patchesEvaluated: sortedPatches.length,
        mutationsApplied: stats.mutationsApplied,
        testsPassed: stats.testsPassed,
        testsFailed: stats.testsFailed,
        complianceScore,
        violations: stats.violations,
        collisionResolutions,
      },
    };
  }

  // ==========================================================================
  // 内部方法
  // ==========================================================================

  /**
   * 阶段 1：Rule Evaluator
   * 遍历语法规则，对每条规则的 targetPath 取值并检查 condition
   */
  private evaluateRules(rawIR: RawDesignIR): RuleEvaluationResult[] {
    return this.grammar.rules.map((rule) => {
      const resolved = JsonPointerResolver.resolve(rawIR, rule.targetPath);

      if (!resolved.found) {
        return { rule, triggered: false, targetFound: false };
      }

      const currentValue = resolved.value;
      const triggered = this.checkCondition(currentValue, rule.condition);

      return {
        rule,
        triggered,
        originalValue: currentValue,
        targetFound: true,
      };
    });
  }

  /**
   * 检查规则条件是否满足
   */
  private checkCondition(value: unknown, condition: GrammarRuleCondition): boolean {
    if (typeof value !== "number" && typeof condition.value === "number") {
      return false;
    }

    const v = value as number;

    // between / not_between：value 必须为 [min, max] 元组
    if (condition.operator === "between" || condition.operator === "not_between") {
      if (!Array.isArray(condition.value) || condition.value.length !== 2) {
        return false;
      }
      const [min, max] = condition.value as [number, number];
      const inRange = v >= min && v <= max;
      return condition.operator === "between" ? inRange : !inRange;
    }

    const threshold = condition.value as number;

    switch (condition.operator) {
      case "<":
        return v < threshold;
      case ">":
        return v > threshold;
      case "<=":
        return v <= threshold;
      case ">=":
        return v >= threshold;
      case "==":
        return deepEqual(v, threshold);
      case "!=":
        return !deepEqual(v, threshold);
      default:
        return false;
    }
  }

  /**
   * 阶段 2：Mutation Planner
   * 从触发的规则评估结果构建 RFC 6902 补丁
   */
  private buildPatches(evaluations: RuleEvaluationResult[]): RFC6902Op[] {
    const patches: RFC6902Op[] = [];

    for (const evalResult of evaluations) {
      if (!evalResult.triggered || !evalResult.targetFound) continue;

      const { rule, originalValue } = evalResult;
      const audit: AuditMetadata = {
        ruleId: rule.ruleId,
        principle: rule.principle,
        reason: rule.reason,
        fromValue: originalValue,
      };

      // 多补丁模式：若 rule.patches 存在且非空，优先使用
      if (rule.patches && rule.patches.length > 0) {
        for (const patch of rule.patches) {
          if (patch.op === "remove") {
            patches.push({ op: "remove", path: patch.path, audit });
          } else if (patch.value !== undefined) {
            patches.push({
              op: patch.op,
              path: patch.path,
              value: patch.value,
              audit,
            });
          }
        }
        continue;
      }

      // 单补丁模式（向后兼容）
      if (rule.mutation.op === "replace" && rule.mutation.value !== undefined) {
        patches.push({
          op: "replace",
          path: rule.targetPath,
          value: rule.mutation.value,
          audit,
        });
      } else if (rule.mutation.op === "add" && rule.mutation.value !== undefined) {
        patches.push({
          op: "add",
          path: rule.targetPath,
          value: rule.mutation.value,
          audit,
        });
      } else if (rule.mutation.op === "remove") {
        patches.push({
          op: "remove",
          path: rule.targetPath,
          audit,
        });
      }
    }

    return patches;
  }

  /**
   * 阶段 3：Collision Resolver
   *
   * 所有规则均对 ORIGINAL_IR 一次性求值，故同一写入路径可被多条规则同时命中。
   * 此前终值由 ruleId 排序 + 线性覆盖的副产品决定（规则命名 → 业务优先级的隐式耦合）。
   * 现以规则声明的 priority 显式裁决，落败补丁在应用前剔除，使
   * patches / mutationsApplied / violations 只反映真正落地的变更。
   *
   * 数组追加（路径以 /- 结尾）与非写入操作（move/copy/test）不参与裁决。
   */
  private resolveCollisions(patches: RFC6902Op[]): CollisionResolutionResult {
    const groups = new Map<string, RFC6902Op[]>();
    const passthrough: RFC6902Op[] = [];

    for (const patch of patches) {
      if (!COLLIDABLE_OPS.has(patch.op) || patch.path.endsWith("/-")) {
        passthrough.push(patch);
        continue;
      }
      const group = groups.get(patch.path);
      if (group) {
        group.push(patch);
      } else {
        groups.set(patch.path, [patch]);
      }
    }

    const winners: RFC6902Op[] = [];
    const resolutions: CollisionResolution[] = [];

    for (const [path, group] of groups) {
      if (group.length === 1) {
        winners.push(group[0]);
        continue;
      }

      const maxPriority = Math.max(...group.map((p) => this.priorityOf(p.audit.ruleId)));
      const contenders = group
        .filter((p) => this.priorityOf(p.audit.ruleId) === maxPriority)
        .sort((a, b) => compareAscii(a.audit.ruleId, b.audit.ruleId));

      if (contenders.length > 1 && !this.isSameWrite(contenders)) {
        const ids = contenders.map((p) => p.audit.ruleId).join(", ");
        throw new CompilerError(
          CompilerErrorCode.PATCH_ORDER_VIOLATION,
          `同一路径 ${path} 上多条规则并列最高优先级 ${maxPriority} 且写入值不同：${ids}。` +
            `请在 grammar pack 中为其声明不同的 priority。`,
        );
      }

      const winner = contenders[0];
      winners.push(winner);

      // 落败者分两类：与胜者并列最高优先级（同值，由 ASCII 决出）、以及优先级更低
      const losers = group
        .filter((p) => p !== winner)
        .map((p) => ({
          ruleId: p.audit.ruleId,
          reason: (this.priorityOf(p.audit.ruleId) === maxPriority
            ? "EQUAL_PRIORITY_IDENTICAL_WRITE"
            : "HIGHER_PRIORITY") as CollisionResolutionReason,
        }))
        .sort((a, b) => compareAscii(a.ruleId, b.ruleId));

      resolutions.push({ path, winnerRuleId: winner.audit.ruleId, losers });
    }

    resolutions.sort((a, b) => compareAscii(a.path, b.path));

    return { winners: [...passthrough, ...winners], resolutions };
  }

  /** 读取规则声明的碰撞优先级，缺省 0 */
  private priorityOf(ruleId: string): number {
    return this.grammar.rules.find((r) => r.ruleId === ruleId)?.priority ?? 0;
  }

  /** 判断一组同路径补丁是否写入完全相同的结果（相同则不构成冲突） */
  private isSameWrite(patches: RFC6902Op[]): boolean {
    const [first, ...rest] = patches;
    return rest.every((p) => {
      if (p.op !== first.op) return false;
      if (p.op === "remove" || first.op === "remove") return p.op === first.op;
      return deepEqual(
        (p as Extract<RFC6902Op, { op: "add" | "replace" }>).value,
        (first as Extract<RFC6902Op, { op: "add" | "replace" }>).value,
      );
    });
  }

  /** 读取规则声明的审计风险等级；规则缺失时回退到调用点的既有字面量 */
  private severityOf(
    ruleId: string,
    fallback: "P0_CRITICAL" | "P1_WARNING" | "P2_INFO",
  ): "P0_CRITICAL" | "P1_WARNING" | "P2_INFO" {
    return this.grammar.rules.find((r) => r.ruleId === ruleId)?.severity ?? fallback;
  }

  /**
   * 阶段 4：Deterministic Sorter
   * 按 audit.ruleId ASCII 码位升序排序（不依赖运行环境 locale）
   */
  private sortPatches(patches: RFC6902Op[]): RFC6902Op[] {
    return [...patches].sort((a, b) => compareAscii(a.audit.ruleId, b.audit.ruleId));
  }

  /**
   * 从 rawIR 构建 ValidatedSceneGraph 深拷贝
   * P0 物理同构：RawDesignIR 的 composition/camera/lighting/materials/color 与 ValidatedSceneGraph 结构一致
   */
  private buildSceneGraph(rawIR: RawDesignIR): ValidatedSceneGraph {
    return structuredClone({
      composition: rawIR.composition,
      camera: rawIR.camera,
      lighting: rawIR.lighting,
      materials: rawIR.materials,
      color: rawIR.color,
    }) as ValidatedSceneGraph;
  }

  /**
   * 阶段 5：RFC 6902 Applier
   * 顺序应用补丁到 sceneGraph，记录统计信息
   */
  private applyPatches(sceneGraph: ValidatedSceneGraph, patches: RFC6902Op[]): ApplyStats {
    const stats: ApplyStats = {
      mutationsApplied: 0,
      testsPassed: 0,
      testsFailed: 0,
      violations: [],
      ruleInputs: [],
    };

    for (const patch of patches) {
      switch (patch.op) {
        case "replace":
          this.applyReplace(sceneGraph, patch);
          stats.mutationsApplied++;
          stats.violations.push({
            ruleId: patch.audit.ruleId,
            severity: this.severityOf(patch.audit.ruleId, "P1_WARNING"),
            actionTaken: "MUTATED",
            message: patch.audit.reason,
          });
          stats.ruleInputs.push(this.buildRuleInput(patch));
          break;

        case "add":
          this.applyAdd(sceneGraph, patch);
          stats.mutationsApplied++;
          stats.violations.push({
            ruleId: patch.audit.ruleId,
            severity: this.severityOf(patch.audit.ruleId, "P1_WARNING"),
            actionTaken: "MUTATED",
            message: patch.audit.reason,
          });
          stats.ruleInputs.push(this.buildRuleInput(patch));
          break;

        case "remove":
          this.applyRemove(sceneGraph, patch);
          stats.mutationsApplied++;
          stats.violations.push({
            ruleId: patch.audit.ruleId,
            severity: this.severityOf(patch.audit.ruleId, "P0_CRITICAL"),
            actionTaken: "MUTATED",
            message: patch.audit.reason,
          });
          break;

        case "move":
          this.applyMove(sceneGraph, patch);
          stats.mutationsApplied++;
          break;

        case "copy":
          this.applyCopy(sceneGraph, patch);
          stats.mutationsApplied++;
          break;

        case "test":
          try {
            this.applyTest(sceneGraph, patch);
            stats.testsPassed++;
            stats.violations.push({
              ruleId: patch.audit.ruleId,
              severity: "P2_INFO",
              actionTaken: "TESTED",
              message: `Test passed at ${patch.path}`,
            });
          } catch {
            stats.testsFailed++;
            stats.violations.push({
              ruleId: patch.audit.ruleId,
              severity: "P0_CRITICAL",
              actionTaken: "REJECTED_ERROR",
              message: `Test failed at ${patch.path}`,
            });
          }
          break;
      }
    }

    return stats;
  }

  /**
   * 构建 ScoringEngine 的 RuleEvaluationInput
   */
  private buildRuleInput(
    patch: Extract<RFC6902Op, { op: "replace" | "add" }>,
  ): RuleEvaluationInput {
    // 根据规则 severity 设置阻尼系数（四级约束空间的阻尼平滑）
    const rule = this.grammar.rules.find((r) => r.ruleId === patch.audit.ruleId);
    const dampingFactor = rule
      ? rule.severity === "P0_CRITICAL"
        ? 1.0
        : rule.severity === "P1_WARNING"
          ? 0.8
          : 0.5
      : 0.8;

    return {
      ruleId: patch.audit.ruleId,
      category: this.inferCategoryFromPath(patch.path),
      mutated: true,
      originalValue: typeof patch.audit.fromValue === "number" ? patch.audit.fromValue : undefined,
      targetValue: typeof patch.value === "number" ? patch.value : undefined,
      dampingFactor,
    };
  }

  /**
   * 从路径推断规则分类（用于 ScoringEngine）
   */
  private inferCategoryFromPath(path: string): "composition" | "lighting" | "color" | "materials" {
    if (path.startsWith("/composition")) return "composition";
    if (path.startsWith("/lighting")) return "lighting";
    if (path.startsWith("/color")) return "color";
    if (path.startsWith("/materials")) return "materials";
    return "composition";
  }

  // ==========================================================================
  // RFC 6902 原子操作实现
  // ==========================================================================

  /**
   * add 操作
   * - 对象：属性已存在则覆盖，不存在则插入
   * - 数组：/path/0 在索引 0 处插入（后续后移），/path/- 末尾追加
   */
  private applyAdd(
    doc: ValidatedSceneGraph,
    patch: Extract<RFC6902Op, { op: "add" }>,
  ): void {
    const parentResult = this.resolveParent(doc, patch.path);

    if (parentResult.parent === null || parentResult.key === null) {
      throw new CompilerError(
        CompilerErrorCode.PATCH_PATH_NOT_FOUND,
        `add: cannot resolve parent for path ${patch.path}`,
      );
    }

    const { parent, key, isEndOfArray } = parentResult;

    if (Array.isArray(parent)) {
      if (isEndOfArray) {
        parent.push(patch.value);
      } else {
        const index = Number(key);
        parent.splice(index, 0, patch.value);
      }
    } else {
      (parent as Record<string, unknown>)[key] = patch.value;
    }

    // 参数状态递进：如果目标是参数的 value 字段，标记父参数为 grammar-derived
    this.markGrammarDerivedIfParameter(doc, patch.path, patch.audit.ruleId);
  }

  /**
   * remove 操作 — 目标路径必须存在
   */
  private applyRemove(
    doc: ValidatedSceneGraph,
    patch: Extract<RFC6902Op, { op: "remove" }>,
  ): void {
    const resolved = JsonPointerResolver.resolve(doc, patch.path);
    if (!resolved.found) {
      throw new CompilerError(
        CompilerErrorCode.PATCH_PATH_NOT_FOUND,
        `remove: target path not found: ${patch.path}`,
      );
    }

    const parentResult = this.resolveParent(doc, patch.path);
    if (parentResult.parent === null || parentResult.key === null) return;

    const { parent, key } = parentResult;
    if (Array.isArray(parent)) {
      const index = Number(key);
      parent.splice(index, 1);
    } else {
      delete (parent as Record<string, unknown>)[key];
    }
  }

  /**
   * replace 操作 — 目标路径必须存在
   */
  private applyReplace(
    doc: ValidatedSceneGraph,
    patch: Extract<RFC6902Op, { op: "replace" }>,
  ): void {
    const resolved = JsonPointerResolver.resolve(doc, patch.path);
    if (!resolved.found) {
      throw new CompilerError(
        CompilerErrorCode.PATCH_PATH_NOT_FOUND,
        `replace: target path not found: ${patch.path}`,
      );
    }

    const parentResult = this.resolveParent(doc, patch.path);
    if (parentResult.parent === null || parentResult.key === null) return;

    const { parent, key } = parentResult;
    if (Array.isArray(parent)) {
      const index = Number(key);
      parent[index] = patch.value;
    } else {
      (parent as Record<string, unknown>)[key] = patch.value;
    }

    // 参数状态递进：标记父参数为 grammar-derived
    this.markGrammarDerivedIfParameter(doc, patch.path, patch.audit.ruleId);
  }

  /**
   * move 操作 — 等价于 remove(from) 后 add(path, value)
   */
  private applyMove(
    doc: ValidatedSceneGraph,
    patch: Extract<RFC6902Op, { op: "move" }>,
  ): void {
    const fromResolved = JsonPointerResolver.resolve(doc, patch.from);
    if (!fromResolved.found) {
      throw new CompilerError(
        CompilerErrorCode.PATCH_PATH_NOT_FOUND,
        `move: source path not found: ${patch.from}`,
      );
    }

    const value = fromResolved.value;
    this.applyRemove(doc, { op: "remove", path: patch.from, audit: patch.audit });
    this.applyAdd(doc, { op: "add", path: patch.path, value, audit: patch.audit });
  }

  /**
   * copy 操作 — 读取 from 的值并 add(path, value)
   */
  private applyCopy(
    doc: ValidatedSceneGraph,
    patch: Extract<RFC6902Op, { op: "copy" }>,
  ): void {
    const fromResolved = JsonPointerResolver.resolve(doc, patch.from);
    if (!fromResolved.found) {
      throw new CompilerError(
        CompilerErrorCode.PATCH_PATH_NOT_FOUND,
        `copy: source path not found: ${patch.from}`,
      );
    }

    const value = structuredClone(fromResolved.value);
    this.applyAdd(doc, { op: "add", path: patch.path, value, audit: patch.audit });
  }

  /**
   * test 操作 — 深度相等核对，不相等则抛出 PATCH_TEST_FAILED
   */
  private applyTest(
    doc: ValidatedSceneGraph,
    patch: Extract<RFC6902Op, { op: "test" }>,
  ): void {
    const resolved = JsonPointerResolver.resolve(doc, patch.path);
    if (!resolved.found) {
      throw new CompilerError(
        CompilerErrorCode.PATCH_TEST_FAILED,
        `test: target path not found: ${patch.path}`,
      );
    }

    if (!deepEqual(resolved.value, patch.value)) {
      throw new CompilerError(
        CompilerErrorCode.PATCH_TEST_FAILED,
        `test: value mismatch at ${patch.path}`,
      );
    }
  }

  // ==========================================================================
  // 辅助函数
  // ==========================================================================

  /**
   * 解析路径的父节点和键名
   */
  private resolveParent(
    doc: ValidatedSceneGraph,
    pointer: string,
  ): { parent: unknown; key: string | null; isEndOfArray: boolean } {
    const tokens = JsonPointerResolver.parse(pointer);
    if (tokens.length === 0) {
      return { parent: null, key: null, isEndOfArray: false };
    }

    const parentPath = "/" + tokens.slice(0, -1).join("/");
    const key = tokens[tokens.length - 1];

    const parentResolved = JsonPointerResolver.resolve(doc, parentPath);
    if (!parentResolved.found) {
      return { parent: null, key: null, isEndOfArray: false };
    }

    const isEndOfArray = Array.isArray(parentResolved.value) && key === "-";
    return { parent: parentResolved.value, key, isEndOfArray };
  }

  /**
   * 参数状态递进：如果目标路径指向参数的 value 字段，标记父参数为 grammar-derived
   *
   * 例如 /composition/negativeSpaceRatio/value → 父节点 /composition/negativeSpaceRatio 是参数节点
   * 标记其 status="grammar-derived", source="grammar-rule", derivedFrom=ruleId
   */
  private markGrammarDerivedIfParameter(
    doc: ValidatedSceneGraph,
    targetPath: string,
    ruleId: string,
  ): void {
    const tokens = JsonPointerResolver.parse(targetPath);
    if (tokens.length < 2) return;

    // 检查最后一个 token 是否为 "value"
    const lastToken = tokens[tokens.length - 1];
    if (lastToken !== "value") return;

    // 父节点路径
    const parentPath = "/" + tokens.slice(0, -1).join("/");
    const parentResolved = JsonPointerResolver.resolve(doc, parentPath);

    if (!parentResolved.found) return;

    const parent = parentResolved.value as Record<string, unknown>;
    // 检查是否为参数节点（有 confidence/status/evidence/source 字段）
    if (
      typeof parent.confidence === "number" &&
      typeof parent.status === "string" &&
      Array.isArray(parent.evidence) &&
      typeof parent.source === "string"
    ) {
      parent.status = "grammar-derived";
      parent.source = "grammar-rule";
      parent.derivedFrom = ruleId;
    }
  }
}
