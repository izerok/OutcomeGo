import { JSONSchema, Schema } from "effect";

/**
 * Enterprise-mode-only agent tools for searching, inspecting, installing, and invoking
 * Hub-governed Enterprise Templates (role bots & workflow templates) and Enterprise Skills.
 *
 * Completely hidden in personal space; double-gated in both apps/computer dynamic-catalog
 * and apps/server InternalToolService.
 */

const NonEmptyText = (max: number) => Schema.String.pipe(Schema.minLength(1), Schema.maxLength(max));
const OptionalText = (max: number) => Schema.optional(Schema.String.pipe(Schema.maxLength(max)));

export const ENTERPRISE_TEMPLATE_TOOL_INPUTS = {
  SearchEnterpriseTemplates: Schema.Struct({
    /** Keyword to filter enterprise templates and skills by title, summary, or skill name. Omit to list all available items. */
    query: OptionalText(200),
    /** Filter templates by kind. Defaults to "all". */
    templateKind: Schema.optional(Schema.Literal("all", "enterprise_bot", "outcome_workflow")),
    /** Whether to also include approved standalone enterprise skills from Hub. Defaults to true. */
    includeSkills: Schema.optional(Schema.Boolean),
  }),
  GetEnterpriseTemplate: Schema.Struct({
    /** Enterprise template id returned by SearchEnterpriseTemplates. */
    templateId: NonEmptyText(120),
    /** Optional specific published version (e.g. "1"). Omit for latest published version. */
    templateVersion: OptionalText(40),
  }),
  InstallEnterpriseTemplate: Schema.Struct({
    /** Enterprise template id returned by SearchEnterpriseTemplates. */
    templateId: NonEmptyText(120),
    /** Optional specific published version. Omit for latest published version. */
    templateVersion: OptionalText(40),
    /**
     * Installation mode:
     * - "apply_to_self" (default): install the template's embedded/referenced enterprise skills and read-only knowledge pack files directly onto this bot without altering its identity or model policy.
     * - "create_bot": instantiate a brand-new enterprise role bot owned by the current employee from a role_bot template.
     */
    mode: Schema.optional(Schema.Literal("apply_to_self", "create_bot")),
    /** Optional custom display name when mode is "create_bot". */
    botName: OptionalText(120),
  }),
  InstallEnterpriseSkill: Schema.Struct({
    /** Standalone enterprise skill assetId returned by SearchEnterpriseTemplates. */
    assetId: NonEmptyText(120),
    /** Target scope: "bot" installs for this bot; "workspace" shares across the employee's enterprise workspace. Defaults to "bot". */
    scopeType: Schema.optional(Schema.Literal("bot", "workspace")),
  }),
  InvokeEnterpriseTemplate: Schema.Struct({
    /** Enterprise template id returned by SearchEnterpriseTemplates. */
    templateId: NonEmptyText(120),
    /** Optional specific published version. Omit for latest published version. */
    templateVersion: OptionalText(40),
    /** The user task or objective to carry out using this enterprise template. */
    task: NonEmptyText(4000),
    /**
     * Execution mode:
     * - "inline" (default): perform a live Hub compliance check, ensure read-only knowledge files are accessible, and return the full template instructions, skills, and knowledge context so you can execute the task immediately in this turn.
     * - "delegate_bot": locate an active enterprise bot instantiated from this template (or targetBotId) so you can hand off the task via SendToAgent.
     */
    mode: Schema.optional(Schema.Literal("inline", "delegate_bot")),
    /** Optional bot id when mode is "delegate_bot". */
    targetBotId: OptionalText(120),
    /** Whether to include inline previews of mounted/standardized knowledge pack files (default true). */
    includeKnowledgeContent: Schema.optional(Schema.Boolean),
  }),
} as const;

export type EnterpriseTemplateToolName = keyof typeof ENTERPRISE_TEMPLATE_TOOL_INPUTS;

export const ENTERPRISE_TEMPLATE_TOOL_NAMES = Object.keys(
  ENTERPRISE_TEMPLATE_TOOL_INPUTS
) as EnterpriseTemplateToolName[];

export const ENTERPRISE_TEMPLATE_READONLY_TOOL_NAMES = [
  "SearchEnterpriseTemplates",
  "GetEnterpriseTemplate",
] as const satisfies readonly EnterpriseTemplateToolName[];

export const isEnterpriseTemplateTool = (name: string): name is EnterpriseTemplateToolName =>
  (ENTERPRISE_TEMPLATE_TOOL_NAMES as readonly string[]).includes(name);

export const isEnterpriseTemplateReadonlyTool = (name: string): boolean =>
  (ENTERPRISE_TEMPLATE_READONLY_TOOL_NAMES as readonly string[]).includes(name);

export const ENTERPRISE_TEMPLATE_TOOL_DESCRIPTIONS_EN: Record<EnterpriseTemplateToolName, string> = {
  SearchEnterpriseTemplates:
    "Enterprise mode only. Search Hub-approved Enterprise Templates (role bots and workflow templates) and standalone Enterprise Skills available to the current employee, together with local installation status. Always call this when the user asks about enterprise templates, enterprise skills, or company-provided capabilities — never look for them in SearchPlugins or local folders.",
  GetEnterpriseTemplate:
    "Enterprise mode only. Read the full published specification of one Enterprise Template from Hub: role title, system instructions, responsibilities, operating rules, embedded/referenced skills, standardized knowledge pack files, admitted MCP/plugins, live compliance status, and any existing bots already imported from this template. Read-only.",
  InstallEnterpriseTemplate:
    "Enterprise mode only. Install an approved Enterprise Template after live Hub compliance & revocation verification. Use mode=\"apply_to_self\" (default) to install the template's skills and read-only knowledge pack files directly onto the current bot for immediate use; use mode=\"create_bot\" to instantiate a new specialized enterprise bot from a role template. Workflow templates still require employee reauthorization in the Enterprise Template desktop UI.",
  InstallEnterpriseSkill:
    "Enterprise mode only. Install a standalone Hub-approved Enterprise Skill (by assetId from SearchEnterpriseTemplates) with SHA-256 verification into managed enterprise-skills storage. Returns the installed SKILL.md absolute path and full instructions so you can execute the skill immediately in this turn.",
  InvokeEnterpriseTemplate:
    "Enterprise mode only. Execute a user task with an approved Enterprise Template after a live Hub revocation and policy check. In mode=\"inline\" (default), loads the template's system instructions, skills, and standardized read-only knowledge pack files (with local paths and inline previews) so you can apply them immediately in the current turn. In mode=\"delegate_bot\", resolves an already-instantiated bot for that template so you can delegate via SendToAgent.",
};

export const ENTERPRISE_TEMPLATE_TOOL_DESCRIPTIONS_ZH: Record<EnterpriseTemplateToolName, string> = {
  SearchEnterpriseTemplates:
    "仅企业模式可用。检索企业 Hub 已审核发布的「企业模板」（岗位机器人模板、工作流模板）与独立「企业技能」，并附带当前工作区/机器人的安装状态。当用户询问企业模板、企业技能或公司内置能力时必须调用此工具，不要去 SearchPlugins 插件市场或本机目录盲搜。",
  GetEnterpriseTemplate:
    "仅企业模式可用。只读获取单个已发布企业模板的完整详情：岗位职责、系统指令、内嵌/引用技能（SKILL.md）、标准化知识包文件清单、企业准入插件依赖、实时合规/停用状态以及当前空间已由该模板创建的机器人列表。",
  InstallEnterpriseTemplate:
    "仅企业模式可用。实时通过 Hub 准入与吊销校验后安装企业模板。默认 mode=\"apply_to_self\" 将模板的技能与标准化只读知识包直接安装到当前机器人立即可用（不覆盖原有人格与模型策略）；mode=\"create_bot\" 基于角色模板新建一个独立企业机器人。工作流模板仍需员工在桌面端「企业模板」弹窗完成二次确认。",
  InstallEnterpriseSkill:
    "仅企业模式可用。按 SearchEnterpriseTemplates 返回的 assetId 一键安装企业资产目录中的独立企业技能（含 Hub 实时校验与 SHA-256 校验），并返回安装后的 SKILL.md 绝对路径与完整正文，当前回合即可直接按技能规范执行。",
  InvokeEnterpriseTemplate:
    "仅企业模式可用。实时通过 Hub 吊销与合规校验后调用指定企业模板处理任务。默认 mode=\"inline\" 返回该模板的指令、技能正文与只读知识包内容/本地路径，让你在本回合立即按模板能力完成任务；mode=\"delegate_bot\" 定位该模板已实例化的专属岗位机器人，便于通过 SendToAgent 委派协同。",
};

export const ENTERPRISE_TEMPLATE_TOOLS = ENTERPRISE_TEMPLATE_TOOL_NAMES.map((name) => ({
  name,
  description: `${ENTERPRISE_TEMPLATE_TOOL_DESCRIPTIONS_EN[name]}\n${ENTERPRISE_TEMPLATE_TOOL_DESCRIPTIONS_ZH[name]}`,
  inputSchema: JSONSchema.make(
    ENTERPRISE_TEMPLATE_TOOL_INPUTS[name] as Schema.Schema.AnyNoContext
  ),
}));

export function decodeEnterpriseTemplateToolInput<Name extends EnterpriseTemplateToolName>(
  name: Name,
  raw: unknown
): (typeof ENTERPRISE_TEMPLATE_TOOL_INPUTS)[Name]["Type"] {
  return Schema.decodeUnknownSync(
    ENTERPRISE_TEMPLATE_TOOL_INPUTS[name] as unknown as Schema.Schema<
      (typeof ENTERPRISE_TEMPLATE_TOOL_INPUTS)[Name]["Type"],
      unknown,
      never
    >
  )(raw ?? {});
}
